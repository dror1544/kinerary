/**
 * The chat's upload queue (chat-outbox.ts): two at a time, a limit is waited out and not a failure, a failure can be tried again, a file
 * the server would refuse never starts, and a job that is let go stops. Against a fake uploader, with the clock under the test's control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { UPLOAD_CONCURRENCY, UploadQueue } from "./chat-outbox";
import type { UploadedFile } from "./chat-api";

type Held = { file: File; finish: () => void; fail: (error: ApiError) => void; signal: AbortSignal; progress: (n: number) => void };

function harness() {
  const started: Held[] = [];
  const upload = (file: File, onProgress: (n: number) => void, signal: AbortSignal) => new Promise<UploadedFile>((resolve, reject) => {
    const held: Held = {
      file, signal, progress: onProgress,
      finish: () => resolve({ id: `${started.indexOf(held)}`.padStart(32, "0"), filename: file.name, mime: "image/png", size: file.size }),
      fail: reject,
    };
    signal.addEventListener("abort", () => reject(new ApiError("aborted", 0, {})), { once: true });
    started.push(held);
  });
  return { started, queue: new UploadQueue(upload, () => null) };
}
const file = (name: string, size = 10) => new File([new Uint8Array(size)], name, { type: "image/png" });
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("UploadQueue", () => {
  it("runs two uploads at a time, in the order the files were picked, and starts the next when one ends", async () => {
    const { started, queue } = harness();
    ["a", "b", "c", "d"].forEach((name) => queue.add(file(`${name}.png`)));
    await settle();
    expect(UPLOAD_CONCURRENCY).toBe(2);
    expect(started.map((held) => held.file.name)).toEqual(["a.png", "b.png"]);
    started[0]!.finish();
    await settle();
    expect(started.map((held) => held.file.name)).toEqual(["a.png", "b.png", "c.png"]);
    started[1]!.finish(); started[2]!.finish();
    await settle();
    expect(started).toHaveLength(4);
    started[3]!.finish();
    await settle();
    expect([...["u1", "u2", "u3", "u4"]].map((key) => queue.get(key)!.status)).toEqual(["done", "done", "done", "done"]);
    expect(queue.get("u3")!.uploaded).toMatchObject({ filename: "c.png" });
  });

  it("a file the server would refuse (over 25 MB, empty) is a failed job and never starts; a refused file is not retried", async () => {
    const { started, queue } = harness();
    const big = queue.add(Object.defineProperty(file("big.png"), "size", { value: 25 * 1024 * 1024 + 1 }));
    const empty = queue.add(new File([], "e.png", { type: "image/png" }));
    await settle();
    expect(started).toHaveLength(0);
    expect([big.status, big.error, empty.status, empty.error]).toEqual(["failed", "file_too_large", "failed", "no_file"]);
    queue.retry(big.key);
    expect(queue.get(big.key)!.status).toBe("failed");
  });

  it("a limit (429) is waited out and tried again, not shown as a failure: the server's Retry-After decides how long", async () => {
    const { started, queue } = harness();
    const job = queue.add(file("a.png"));
    await settle();
    started[0]!.fail(new ApiError("too_many_uploads_in_flight", 429, { retry_after: 2 }));
    await settle();
    expect(job.status).toBe("queued");
    await vi.advanceTimersByTimeAsync(1_900);
    expect(started).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(started).toHaveLength(2);
    started[1]!.finish();
    await settle();
    expect(job.status).toBe("done");
  });

  it("a limit that does not lift becomes a failure after a few tries; a refusal such as an unsupported type fails at once and says why", async () => {
    const { started, queue } = harness();
    const limited = queue.add(file("a.png"));
    for (let attempt = 0; attempt < 12 && limited.status !== "failed"; attempt += 1) {
      await vi.advanceTimersByTimeAsync(31_000);
      started.at(-1)!.fail(new ApiError("rate_limited", 429, { retry_after: 60 }));
      await settle();
    }
    expect(limited).toMatchObject({ status: "failed", error: "rate_limited" });
    const refused = queue.add(file("run.exe"));
    await settle();
    started.at(-1)!.fail(new ApiError("unsupported_file_type", 415, {}));
    await settle();
    expect(refused).toMatchObject({ status: "failed", error: "unsupported_file_type" });
    queue.retry(refused.key);
    expect(refused.status).toBe("failed"); // the same bytes get the same answer
  });

  it("a failed upload can be tried again, and the next file did not wait for it", async () => {
    const { started, queue } = harness();
    const first = queue.add(file("a.png"));
    const second = queue.add(file("b.png"));
    await settle();
    started[0]!.fail(new ApiError("save_failed", 500, {}));
    await settle();
    expect(first.status).toBe("failed");
    started[1]!.finish();
    await settle();
    expect(second.status).toBe("done");
    queue.retry(first.key);
    await settle();
    expect(started).toHaveLength(3);
    started[2]!.finish();
    await settle();
    expect(first).toMatchObject({ status: "done", error: undefined });
  });

  it("letting a job go aborts it and frees its place for the next one; its progress is reported without a flood", async () => {
    const { started, queue } = harness();
    const a = queue.add(file("a.png"));
    queue.add(file("b.png"));
    queue.add(file("c.png"));
    await settle();
    expect(started).toHaveLength(2);
    started[0]!.progress(0.5);
    started[0]!.progress(0.505);
    expect(a.progress).toBe(0.5);
    queue.release(a.key);
    await settle();
    expect(started[0]!.signal.aborted).toBe(true);
    expect(queue.get(a.key)).toBeUndefined();
    expect(started).toHaveLength(3);
  });

  it("an uploaded file can be uploaded again (a message that waited past the server's claim window)", async () => {
    const { started, queue } = harness();
    const job = queue.add(file("a.png"));
    await settle();
    started[0]!.finish();
    await settle();
    expect(job.status).toBe("done");
    queue.refresh(job.key);
    await settle();
    expect(job).toMatchObject({ status: "uploading", uploaded: undefined });
    started[1]!.finish();
    await settle();
    expect(job.status).toBe("done");
    expect(started).toHaveLength(2);
  });

  it("when the page goes away nothing more starts; reopening (React's development double-mount) goes on", async () => {
    const { started, queue } = harness();
    queue.add(file("a.png"));
    queue.dispose();
    queue.add(file("b.png"));
    await settle();
    expect(started[0]!.signal.aborted).toBe(true);
    expect(started).toHaveLength(1);
    queue.reopen();
    await settle();
    expect(started.length).toBeGreaterThan(1);
  });

  it("a request that dies with the network (status 0) is tried again by itself a few times before it is a failure the member sees", async () => {
    const { started, queue } = harness();
    const job = queue.add(file("a.png"));
    await settle();
    started[0]!.fail(new ApiError("network", 0, {}));
    await settle();
    expect(job.status).toBe("queued");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(started).toHaveLength(2);
    started[1]!.fail(new ApiError("network", 0, {}));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(started).toHaveLength(3);
    started[2]!.fail(new ApiError("network", 0, {}));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(started).toHaveLength(4);
    started[3]!.fail(new ApiError("network", 0, {}));
    await settle();
    expect(job).toMatchObject({ status: "failed", error: "network" });
    // A refusal is not the road: it fails at once, whatever is left of the tries.
    const refused = queue.add(file("b.png"));
    await settle();
    started[4]!.fail(new ApiError("unsupported_file_type", 415, {}));
    await settle();
    expect(refused).toMatchObject({ status: "failed", error: "unsupported_file_type" });
  });

  it("recover: an upload that has done nothing for 15 seconds is taken for one the system froze and goes again from its first byte, without being a failure", async () => {
    const { started, queue } = harness();
    const job = queue.add(file("a.png"));
    await settle();
    expect(queue.recover(Date.now() + 5_000), "a request that is making progress is left alone").toBe(0);
    expect(queue.recover(Date.now() + 16_000)).toBe(1);
    await settle();
    expect(started[0]!.signal.aborted).toBe(true);
    expect(started).toHaveLength(2);
    expect(job.status).toBe("uploading");
    started[1]!.finish();
    await settle();
    expect(job.status).toBe("done");
  });

  it("recover: a job that failed because of the road goes again; one the server refused does not", async () => {
    const { started, queue } = harness();
    const down = queue.add(file("a.png"));
    const refused = queue.add(file("b.png"));
    await settle();
    started[0]!.fail(new ApiError("HTTP_503", 503, {}));
    started[1]!.fail(new ApiError("file_too_large", 413, {}));
    await settle();
    expect(down.status).toBe("failed");
    expect(refused.status).toBe("failed");
    expect(queue.recover()).toBe(1);
    await settle();
    expect(down.status).toBe("uploading");
    expect(refused.status).toBe("failed");
  });

  it("a file that was up and is let go of, or uploaded again, is told to the room (the server is asked to let it go); one a message claimed is not", async () => {
    const { started, queue } = harness();
    const forgotten: string[] = [];
    queue.onForget = (uploaded) => forgotten.push(uploaded.id);
    const a = queue.add(file("a.png"));
    const b = queue.add(file("b.png"));
    await settle();
    started[0]!.finish(); started[1]!.finish();
    await settle();
    const idA = a.uploaded!.id; const idB = b.uploaded!.id;
    queue.release(a.key); // taken off
    queue.release(b.key, true); // claimed by a message that was posted
    expect(forgotten).toEqual([idA]);
    const c = queue.add(file("c.png"));
    await settle();
    started[2]!.finish();
    await settle();
    const idC = c.uploaded!.id;
    queue.refresh(c.key);
    expect(forgotten).toEqual([idA, idC]);
    expect(forgotten).not.toContain(idB);
  });
});
