import { beforeEach, describe, expect, test } from "bun:test";
import { claimInstance, claimedDirectories, resetInstances } from "./instance-registry";

beforeEach(() => {
  resetInstances();
});

describe("one plugin instance per directory", () => {
  test("a second claim for the same directory stops the first", () => {
    const calls: string[] = [];
    claimInstance("/repo", () => calls.push("first"));
    claimInstance("/repo", () => calls.push("second"));

    expect(calls).toEqual(["first"]);
    expect(claimedDirectories()).toEqual(["/repo"]);
  });

  test("different directories own themselves", () => {
    const calls: string[] = [];
    claimInstance("/a", () => calls.push("a"));
    claimInstance("/b", () => calls.push("b"));

    expect(calls).toEqual([]);
    expect(claimedDirectories().sort()).toEqual(["/a", "/b"]);
  });

  test("release is idempotent and touches only its own directory", () => {
    const calls: string[] = [];
    const releaseA = claimInstance("/a", () => calls.push("a"));
    claimInstance("/b", () => calls.push("b"));

    releaseA();
    releaseA();

    expect(calls).toEqual(["a"]);
    expect(claimedDirectories()).toEqual(["/b"]);
  });

  test("the replaced instance's release cannot evict its replacement", () => {
    const calls: string[] = [];
    const releaseFirst = claimInstance("/repo", () => calls.push("first"));
    claimInstance("/repo", () => calls.push("second"));

    // OpenCode disposes the old setup after the new one took over.
    releaseFirst();

    expect(calls).toEqual(["first"]);
    expect(claimedDirectories()).toEqual(["/repo"]);
  });

  test("a teardown that throws does not block the takeover", () => {
    claimInstance("/repo", () => {
      throw new Error("stop failed");
    });
    // The new instance is installed and owns the directory despite the failure.
    const release = claimInstance("/repo", () => {});
    expect(claimedDirectories()).toEqual(["/repo"]);
    release();
    expect(claimedDirectories()).toEqual([]);
  });
});
