import { describe, expect, test } from "bun:test";
import { staticKeyAuthenticator } from "../../src/auth/principal.ts";

function requestWithAuth(header?: string): Request {
  return new Request("http://localhost/v1/chat/completions", {
    headers: header ? { authorization: header } : {},
  });
}

describe("staticKeyAuthenticator", () => {
  test("resolves a Principal from a principalId:key pair", async () => {
    const authenticate = staticKeyAuthenticator("alice:sk-alice,bob:sk-bob");
    expect(await authenticate(requestWithAuth("Bearer sk-alice"))).toEqual({ id: "alice" });
    expect(await authenticate(requestWithAuth("Bearer sk-bob"))).toEqual({ id: "bob" });
  });

  test("a bare key with no principalId prefix is its own Principal id", async () => {
    const authenticate = staticKeyAuthenticator("just-a-key");
    expect(await authenticate(requestWithAuth("Bearer just-a-key"))).toEqual({ id: "just-a-key" });
  });

  test("an unrecognized key returns null", async () => {
    const authenticate = staticKeyAuthenticator("alice:sk-alice");
    expect(await authenticate(requestWithAuth("Bearer sk-unknown"))).toBeNull();
  });

  test("a missing Authorization header returns null", async () => {
    const authenticate = staticKeyAuthenticator("alice:sk-alice");
    expect(await authenticate(requestWithAuth())).toBeNull();
  });

  test("a non-Bearer Authorization header returns null", async () => {
    const authenticate = staticKeyAuthenticator("alice:sk-alice");
    expect(await authenticate(requestWithAuth("Basic sk-alice"))).toBeNull();
  });

  test("an empty configuration rejects every key", async () => {
    const authenticate = staticKeyAuthenticator("");
    expect(await authenticate(requestWithAuth("Bearer anything"))).toBeNull();
  });
});
