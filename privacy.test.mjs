import test from "node:test";
import assert from "node:assert/strict";
import { sensitive } from "./privacy.mjs";

test("code that builds an authorization header is not a secret", () => {
  for (const code of [
    'const expected = Buffer.from("Bearer " + token);',
    "headers: { Authorization: `Bearer ${token}` },",
    'authorization: "Bearer " + "0".repeat(64)',
    "// Clients send a Bearer token in the header.",
  ])
    assert.equal(sensitive.test(code), false, code);
});

test("a literal bearer token is still a secret", () => {
  for (const secret of [
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
    'fetch(url, { headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl" } })',
    "Bearer dGhpc2lzYXRlc3R0b2tlbg==",
  ])
    assert.equal(sensitive.test(secret), true, secret);
});

test("SSH remotes are not email addresses, real addresses are", () => {
  for (const ok of ["git@github.com:acme/shop.git", '"git@github.com:" + policy.repo'])
    assert.equal(sensitive.test(ok), false, ok);
  for (const bad of ["dana@example.com", "contact: legit@example.org", "agit@example.com"])
    assert.equal(sensitive.test(bad), true, bad);
});
