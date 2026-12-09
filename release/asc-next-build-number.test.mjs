import assert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import test from "node:test";

import {
  computeNextBuildNumber,
  createAscJwt,
  readInfoPlistBuildNumber,
  readPbxprojMaxBuildNumber,
  resolveNextBuildNumber,
} from "./asc-next-build-number.mjs";

test("readPbxprojMaxBuildNumber returns highest CURRENT_PROJECT_VERSION", () => {
  const sample = `
    CURRENT_PROJECT_VERSION = 845;
    CURRENT_PROJECT_VERSION = "901";
    CURRENT_PROJECT_VERSION = 12;
  `;
  assert.equal(readPbxprojMaxBuildNumber(sample), 901);
});

test("readInfoPlistBuildNumber reads CFBundleVersion", () => {
  const plist = `<dict><key>CFBundleVersion</key>\n\t<string>845</string></dict>`;
  assert.equal(readInfoPlistBuildNumber(plist), 845);
  assert.equal(readInfoPlistBuildNumber(`<dict></dict>`), 0);
});

test("computeNextBuildNumber picks max of ASC, local, and lastUploaded plus one", () => {
  assert.equal(
    computeNextBuildNumber({
      ascBuildNumbers: ["840", "850", "not-a-number"],
      localMax: 845,
      lastUploaded: "852",
    }),
    "853",
  );
  assert.equal(
    computeNextBuildNumber({
      ascBuildNumbers: [],
      localMax: 845,
      lastUploaded: "",
    }),
    "846",
  );
});

test("computeNextBuildNumber validates explicit override", () => {
  assert.equal(computeNextBuildNumber({ localMax: 845, override: " 999 " }), "999");
  assert.throws(() => computeNextBuildNumber({ override: "0" }), /positive integer/);
  assert.throws(() => computeNextBuildNumber({ override: "1.2" }), /positive integer/);
});

test("createAscJwt produces a verifiable ES256 JWT", () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const token = createAscJwt({
    keyId: "KEY1234567",
    issuerId: "issuer-uuid",
    privateKeyPem: pem,
    nowSeconds: 1700000000,
  });

  const [headerB64, payloadB64, sigB64] = token.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")), {
    alg: "ES256",
    kid: "KEY1234567",
    typ: "JWT",
  });
  assert.deepEqual(JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")), {
    iss: "issuer-uuid",
    iat: 1700000000,
    exp: 1700000900,
    aud: "appstoreconnect-v1",
  });
  const verified = NodeCrypto.verify(
    "sha256",
    Buffer.from(`${headerB64}.${payloadB64}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(sigB64, "base64url"),
  );
  assert.equal(verified, true);
});

test("resolveNextBuildNumber queries ASC API and increments max", async () => {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    if (url.includes("/v1/apps?")) {
      return { ok: true, json: async () => ({ data: [{ id: "app-123" }] }) };
    }
    if (url.includes("cursor=page2")) {
      return {
        ok: true,
        json: async () => ({
          data: [{ attributes: { version: "1000" } }],
          links: {},
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        data: [{ attributes: { version: "860" } }, { attributes: { version: "859" } }],
        links: { next: "https://api.appstoreconnect.apple.com/v1/builds?cursor=page2" },
      }),
    };
  };

  const next = await resolveNextBuildNumber({
    bundleId: "org.bettermost.mobile",
    keyId: "KEY123",
    issuerId: "ISSUER123",
    privateKeyPem: pem,
    fetchImpl: fakeFetch,
  });

  assert.equal(next, "1001");
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /filter\[bundleId\]=org\.bettermost\.mobile/);
  assert.match(calls[1].url, /filter\[app\]=app-123/);
  assert.match(calls[2].url, /cursor=page2/);
  assert.match(calls[0].auth, /^Bearer /);
});
