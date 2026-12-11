import { SandboxAdapter } from "../base";
import {
  SandboxProvider,
  type AsyncCommandHandle,
  type CommandEvent,
  type CommandOptions,
  type CommandResult,
  type FlooSandboxOptions,
  type SandboxDescriptor,
  type SandboxListOptions,
} from "../types";
import { AsyncQueue } from "../../shared/async-queue";
import { suppressUnhandledRejection } from "../../shared/errors";
import { toShellCommand } from "../../shared/shell";
import { resolveSandboxImage, resolveSandboxResources } from "../image-utils";
import { collectAllAgentReservedPorts } from "../../agents/ports";

/**
 * Floo (https://getfloo.com) runs isolated sandboxes for agents: a
 * sandbox's files live in a workspace, and a micro-VM attaches while a
 * command runs. There is no JavaScript SDK yet, so this adapter speaks
 * the same wire protocol as the official Python SDK (`floo-sandbox` on
 * PyPI): one HTTPS POST per call to `/v1/sandbox/<call>` on Floo's API,
 * signed in with a Floo API key. The request body is one line of JSON
 * (the call's arguments) followed by any bytes the call carries, and
 * the answer comes back in the same shape.
 */
export type FlooRaw = {
  sandboxId?: string;
};

const DEFAULT_API_URL = "https://api.getfloo.com";
// The wire version this adapter speaks, sent as the `Floo-Sandbox-Wire`
// header exactly as the Python SDK sends it.
const WIRE_VERSION = "1";
// How long one `output` call waits server-side for more command output.
const OUTPUT_WAIT_SECONDS = 20;
// Floo gives at most this many ports a tunnel per sandbox.
const MAX_TUNNEL_PORTS = 8;
// Default sandbox lifetime when neither `provider.timeoutMs` nor
// `autoStopMs` is set. Floo requires a lifetime at create time.
const DEFAULT_TIMEOUT_MS = 60 * 60_000;
// First builds of a Dockerfile image can take minutes; the Python SDK
// polls the `image` call until the build finishes.
const IMAGE_BUILD_TIMEOUT_MS = 30 * 60_000;

type FlooAnswer = {
  fields: Record<string, unknown>;
  payload: Buffer;
};

type OutputChunk = {
  stream: "stdout" | "stderr";
  data: Buffer;
};

function parseChunks(answer: FlooAnswer): OutputChunk[] {
  const chunks = answer.fields.chunks;
  if (!Array.isArray(chunks)) {
    throw new Error("Floo sandbox answer made no sense: missing chunks.");
  }
  const parsed: OutputChunk[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    if (
      !Array.isArray(chunk) ||
      (chunk[0] !== 1 && chunk[0] !== 2) ||
      typeof chunk[1] !== "number" ||
      chunk[1] < 0
    ) {
      throw new Error("Floo sandbox answer made no sense: bad chunk.");
    }
    const size = chunk[1] as number;
    parsed.push({
      stream: chunk[0] === 1 ? "stdout" : "stderr",
      data: answer.payload.subarray(offset, offset + size),
    });
    offset += size;
  }
  if (offset !== answer.payload.length) {
    throw new Error("Floo sandbox answer made no sense: chunk sizes.");
  }
  return parsed;
}

export class FlooSandboxAdapter extends SandboxAdapter<
  "floo",
  FlooSandboxOptions,
  FlooRaw
> {
  private sandboxId?: string;
  private readonly declaredPorts = new Set<number>();
  private tunnelsPromise?: Promise<
    Record<string, { host: string; port: number }>
  >;

  constructor(options: FlooSandboxOptions) {
    super(options);
    for (const port of options.provider?.ports ?? []) {
      this.declaredPorts.add(port);
    }
  }

  get provider(): "floo" {
    return SandboxProvider.Floo;
  }

  get raw(): FlooRaw {
    return { sandboxId: this.sandboxId };
  }

  get id(): string | undefined {
    return this.sandboxId;
  }

  protected async provision(): Promise<void> {
    const existing = await this.findMatchingSandbox();
    if (existing) {
      this.sandboxId = existing;
      this.isWarmFlag = true;
      // Sandboxes this adapter creates always declare the agent ports.
      for (const port of collectAllAgentReservedPorts()) {
        this.declaredPorts.add(port);
      }
    } else {
      this.sandboxId = await this.createSandbox();
    }
    // The working directory may not exist in the image yet. This is a
    // filesystem call, so it boots no machine.
    await this.call("mkdir", {
      sandbox_id: this.sandboxId,
      path: this.workingDir,
      parents: true,
    });
  }

  protected override async attachExisting(id: string): Promise<void> {
    // Throws if Floo does not know a sandbox with this id.
    await this.call("session", { sandbox_id: id });
    this.sandboxId = id;
    this.isWarmFlag = true;
    for (const port of collectAllAgentReservedPorts()) {
      this.declaredPorts.add(port);
    }
  }

  async run(
    command: string | string[],
    options?: CommandOptions,
  ): Promise<CommandResult> {
    const handle = await this.runAsync(command, options);
    return handle.wait();
  }

  async runAsync(
    command: string | string[],
    options?: CommandOptions,
  ): Promise<AsyncCommandHandle> {
    this.requireProvisioned();
    const sandboxId = this.requireSandboxId();

    const started = await this.call("run", {
      sandbox_id: sandboxId,
      args: ["/bin/sh", "-lc", toShellCommand(command)],
      workdir: options?.cwd ?? this.workingDir,
      env: this.getMergedEnv(options?.env),
      timeout: options?.timeoutMs
        ? Math.max(1, Math.ceil(options.timeoutMs / 1000))
        : null,
      ...(options?.pty ? { pty: [40, 120] } : {}),
    });
    const processId = started.fields.process_id;
    if (typeof processId !== "string") {
      throw new Error("Floo sandbox answer made no sense: no process_id.");
    }

    const queue = new AsyncQueue<CommandEvent>();
    const decoders = {
      stdout: new TextDecoder(),
      stderr: new TextDecoder(),
    };
    let stdout = "";
    let stderr = "";

    const emit = (chunks: OutputChunk[]) => {
      for (const chunk of chunks) {
        const text = decoders[chunk.stream].decode(chunk.data, {
          stream: true,
        });
        if (!text) continue;
        if (chunk.stream === "stdout") stdout += text;
        else stderr += text;
        queue.push({
          type: chunk.stream,
          chunk: text,
          timestamp: new Date().toISOString(),
        });
      }
    };

    const completion = (async (): Promise<CommandResult> => {
      let answer = started;
      // `after` counts output chunks already taken; an answer may start
      // later than asked when earlier chunks were dropped.
      let taken =
        (typeof answer.fields.after === "number" ? answer.fields.after : 0) +
        parseChunks(answer).length;
      emit(parseChunks(answer));

      while (answer.fields.ended !== true) {
        answer = await this.call("output", {
          sandbox_id: sandboxId,
          process_id: processId,
          after: taken,
          seconds: OUTPUT_WAIT_SECONDS,
        });
        const chunks = parseChunks(answer);
        taken =
          (typeof answer.fields.after === "number"
            ? answer.fields.after
            : taken) + chunks.length;
        emit(chunks);
      }

      for (const stream of ["stdout", "stderr"] as const) {
        const text = decoders[stream].decode();
        if (text) {
          if (stream === "stdout") stdout += text;
          else stderr += text;
          queue.push({
            type: stream,
            chunk: text,
            timestamp: new Date().toISOString(),
          });
        }
      }

      const exitCode = answer.fields.returncode;
      if (typeof exitCode !== "number") {
        const restarted = answer.fields.restarted;
        throw new Error(
          "Floo command ended without an exit code" +
            (typeof restarted === "string" ? `: ${restarted}` : "."),
        );
      }
      queue.push({
        type: "exit",
        exitCode,
        timestamp: new Date().toISOString(),
      });
      queue.finish();
      return {
        exitCode,
        stdout,
        stderr,
        combinedOutput: `${stdout}${stderr}`,
        raw: answer.fields,
      };
    })()
      .catch((error) => {
        queue.fail(error);
        throw error;
      })
      .finally(() => {
        // Best effort: Floo drops a finished command on its own in time.
        void this.call("forget", {
          sandbox_id: sandboxId,
          process_id: processId,
        }).catch(() => undefined);
      });

    // Callers may not await `completion` (e.g. fire-and-forget
    // background processes) — attach a no-op rejection handler so Node
    // does not report the error as an unhandled rejection.
    suppressUnhandledRejection(completion);

    return {
      id: processId,
      raw: started.fields,
      write: async (input: string) => {
        if (!input) return;
        await this.call(
          "stdin",
          { sandbox_id: sandboxId, process_id: processId, end: false },
          Buffer.from(input, "utf8"),
        );
      },
      wait: () => completion,
      kill: async () => {
        await this.call("kill", {
          sandbox_id: sandboxId,
          process_id: processId,
        }).catch(() => undefined);
      },
      [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
    };
  }

  async list(options?: SandboxListOptions): Promise<SandboxDescriptor[]> {
    const answer = await this.call("list", {
      tags: options?.tags ?? this.getTags(),
    });
    const ids = answer.fields.sandboxes;
    if (!Array.isArray(ids)) {
      throw new Error("Floo sandbox answer made no sense: no sandboxes.");
    }
    const descriptors: SandboxDescriptor[] = [];
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const tagsAnswer = await this.call("get_tags", { sandbox_id: id });
      const tags = tagsAnswer.fields.tags;
      descriptors.push({
        provider: this.provider,
        id,
        // Floo's list only returns sandboxes that have not finished.
        state: "running",
        tags:
          tags && typeof tags === "object"
            ? (tags as Record<string, string>)
            : {},
        raw: { sandboxId: id },
      });
    }
    return descriptors;
  }

  async snapshot(): Promise<string | null> {
    this.requireProvisioned();
    const answer = await this.call("snapshot", {
      sandbox_id: this.requireSandboxId(),
      // Matches the Python SDK's default filesystem-snapshot TTL.
      ttl: 30 * 24 * 3600,
    });
    const imageId = answer.fields.image_id;
    return typeof imageId === "string" ? imageId : null;
  }

  async stop(): Promise<void> {
    if (!this.sandboxId) {
      return;
    }
    await this.call("terminate", { sandbox_id: this.sandboxId });
    this.sandboxId = undefined;
    this.tunnelsPromise = undefined;
  }

  async delete(): Promise<void> {
    await this.stop();
  }

  async openPort(port: number): Promise<void> {
    // Floo tunnels are declared at create time, like Modal's; a running
    // sandbox cannot gain new ones. Before provisioning this stages the
    // port for creation. The agent harness ports are pre-declared on
    // every sandbox (see createSandbox), so those always succeed.
    if (!this.sandboxId || this.declaredPorts.has(port)) {
      this.declaredPorts.add(port);
      return;
    }
    throw new Error(
      `Floo sandbox is already running and cannot expose port ${port} dynamically. ` +
        `Declare it at creation time via \`provider.ports\` ` +
        `(e.g. \`provider: { ports: [${port}] }\`).`,
    );
  }

  async getPreviewLink(port: number): Promise<string> {
    this.requireProvisioned();
    if (!this.tunnelsPromise) {
      this.tunnelsPromise = this.call("tunnels", {
        sandbox_id: this.requireSandboxId(),
      }).then((answer) => {
        const tunnels = answer.fields.tunnels;
        return tunnels && typeof tunnels === "object"
          ? (tunnels as Record<string, { host: string; port: number }>)
          : {};
      });
    }
    let tunnels: Record<string, { host: string; port: number }>;
    try {
      tunnels = await this.tunnelsPromise;
    } catch (error) {
      this.tunnelsPromise = undefined;
      throw error;
    }
    const tunnel = tunnels[String(port)];
    if (!tunnel) {
      throw new Error(
        `Floo sandbox does not expose port ${port}. Declare it at ` +
          `creation time via \`provider.ports\`.`,
      );
    }
    return tunnel.port === 443
      ? `https://${tunnel.host}`
      : `https://${tunnel.host}:${tunnel.port}`;
  }

  async uploadFile(
    content: Buffer | string,
    targetPath: string,
  ): Promise<void> {
    this.requireProvisioned();
    const data =
      typeof content === "string" ? Buffer.from(content, "utf8") : content;
    await this.call(
      "write",
      { sandbox_id: this.requireSandboxId(), path: targetPath, mode: null },
      data,
    );
  }

  async downloadFile(sourcePath: string): Promise<Buffer> {
    this.requireProvisioned();
    const answer = await this.call("read", {
      sandbox_id: this.requireSandboxId(),
      path: sourcePath,
    });
    return answer.payload;
  }

  private async createSandbox(): Promise<string> {
    if (this.options.idleTimeoutMs !== undefined) {
      throw new Error(
        "floo sandboxes do not support idleTimeoutMs: a Floo sandbox " +
          "keeps its files and id while idle and reattaches a machine " +
          "on the next command. Use autoStopMs or provider.timeoutMs " +
          "for the sandbox lifetime.",
      );
    }
    if (
      this.options.provider?.timeoutMs !== undefined &&
      this.options.autoStopMs !== undefined
    ) {
      throw new Error(
        "floo sandbox lifetime must use either provider.timeoutMs or " +
          "autoStopMs, but not both.",
      );
    }

    const appAnswer = await this.call("app", {
      name: this.options.provider?.appName ?? "agentbox",
      create_if_missing: true,
    });
    const appId = appAnswer.fields.app_id;
    if (typeof appId !== "string") {
      throw new Error("Floo sandbox answer made no sense: no app_id.");
    }

    const image = await this.resolveImage();
    const ports = this.resolvePorts();
    const resources = resolveSandboxResources(this.options.resources);
    const env = this.getMergedEnv();
    const timeoutMs =
      this.options.provider?.timeoutMs ??
      this.options.autoStopMs ??
      DEFAULT_TIMEOUT_MS;

    const answer = await this.call("create", {
      app_id: appId,
      timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
      ...image,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(ports.length > 0 ? { ports } : {}),
      ...(resources
        ? {
            cpu: [
              resources.cpu ?? 0.25,
              Math.max(1, Math.ceil(resources.cpu ?? 1)),
            ],
            memory: [resources.memoryMiB ?? 512, resources.memoryMiB ?? 512],
          }
        : {}),
    });
    const sandboxId = answer.fields.sandbox_id;
    if (typeof sandboxId !== "string") {
      throw new Error("Floo sandbox answer made no sense: no sandbox_id.");
    }

    try {
      await this.call("set_tags", {
        sandbox_id: sandboxId,
        tags: this.getTags(),
      });
    } catch (error) {
      // Do not leak an untagged sandbox nobody can find again.
      await this.call("terminate", { sandbox_id: sandboxId }).catch(
        () => undefined,
      );
      throw error;
    }
    return sandboxId;
  }

  /**
   * `options.image` is a container registry reference (e.g.
   * `node:22-bookworm`), a Dockerfile, or the `im-…` id `snapshot()`
   * returned; `provider.snapshotId` is the explicit form of the last.
   * A Dockerfile image is built by Floo on first use.
   */
  private async resolveImage(): Promise<
    { image_id: string } | { dockerfile: string }
  > {
    const snapshotId = this.options.provider?.snapshotId;
    if (snapshotId) {
      return { image_id: snapshotId };
    }
    const image = resolveSandboxImage(this.options.image);
    if (!image) {
      throw new Error(
        "floo sandboxes require options.image to reference a container " +
          "image (e.g. \"node:22-bookworm\"), a Dockerfile, or a Floo " +
          "snapshot id from sandbox.snapshot().",
      );
    }
    if (image.startsWith("im-")) {
      return { image_id: image };
    }
    const dockerfile = /^\s*FROM\s/im.test(image)
      ? image.endsWith("\n")
        ? image
        : `${image}\n`
      : `FROM ${image}\n`;

    const deadline = Date.now() + IMAGE_BUILD_TIMEOUT_MS;
    for (;;) {
      const answer = await this.call("image", {
        dockerfile,
        seconds: OUTPUT_WAIT_SECONDS,
      });
      if (answer.fields.built === true) break;
      if (Date.now() > deadline) {
        throw new Error("Floo sandbox image build timed out.");
      }
    }
    return { dockerfile };
  }

  private resolvePorts(): number[] {
    // Pre-declare the agent harness ports, as the Modal adapter does, so
    // a sandbox created without explicit ports still works when an
    // Agent is pointed at it later.
    const ports = new Set<number>([
      ...this.declaredPorts,
      ...collectAllAgentReservedPorts(),
    ]);
    if (ports.size > MAX_TUNNEL_PORTS) {
      throw new Error(
        `floo sandboxes expose at most ${MAX_TUNNEL_PORTS} tunnel ports, ` +
          `got ${ports.size} (including the agent harness ports).`,
      );
    }
    for (const port of ports) this.declaredPorts.add(port);
    return [...ports];
  }

  private async findMatchingSandbox(): Promise<string | undefined> {
    const matches = await this.list();
    return matches[0]?.id;
  }

  private getTags(): Record<string, string> {
    return {
      "agentbox.provider": this.provider,
      ...(this.options.tags ?? {}),
    };
  }

  private requireSandboxId(): string {
    if (!this.sandboxId) {
      throw new Error("Floo sandbox has not been provisioned.");
    }
    return this.sandboxId;
  }

  private async call(
    name: string,
    args: Record<string, unknown>,
    payload?: Buffer,
  ): Promise<FlooAnswer> {
    const apiKey =
      this.options.provider?.apiKey ??
      process.env.FLOO_API_KEY ??
      process.env.FLOO_KEY;
    if (!apiKey) {
      throw new Error(
        "floo sandboxes require a Floo API key: set FLOO_API_KEY or " +
          "pass provider.apiKey.",
      );
    }
    const apiUrl = (
      this.options.provider?.apiUrl ??
      process.env.FLOO_API_URL ??
      DEFAULT_API_URL
    ).replace(/\/+$/, "");
    const orgId = this.options.provider?.orgId ?? process.env.FLOO_ORG_ID;

    const body = Buffer.concat([
      Buffer.from(`${JSON.stringify(args)}\n`, "utf8"),
      ...(payload ? [payload] : []),
    ]);
    const response = await fetch(`${apiUrl}/v1/sandbox/${name}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/octet-stream",
        "Floo-Sandbox-Wire": WIRE_VERSION,
        ...(orgId ? { "X-Floo-Org-Id": orgId } : {}),
      },
      body: new Uint8Array(body),
    });
    const answerBody = Buffer.from(await response.arrayBuffer());
    const newline = answerBody.indexOf(0x0a);
    let fields: Record<string, unknown> | undefined;
    if (newline >= 0) {
      try {
        const parsed: unknown = JSON.parse(
          answerBody.subarray(0, newline).toString("utf8"),
        );
        if (parsed && typeof parsed === "object") {
          fields = parsed as Record<string, unknown>;
        }
      } catch {
        fields = undefined;
      }
    }
    if (!fields) {
      throw new Error(
        `Floo sandbox ${name} call failed with HTTP ${response.status}: ` +
          answerBody.toString("utf8").slice(0, 500),
      );
    }
    const error = fields.error;
    if (error && typeof error === "object") {
      const message = (error as Record<string, unknown>).message;
      throw new Error(
        typeof message === "string"
          ? message
          : `Floo sandbox ${name} call failed.`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `Floo sandbox ${name} call failed with HTTP ${response.status}.`,
      );
    }
    return { fields, payload: answerBody.subarray(newline + 1) };
  }
}
