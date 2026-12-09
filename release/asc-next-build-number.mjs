import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const DEFAULT_API_BASE_URL = "https://api.appstoreconnect.apple.com";
const DEFAULT_BUNDLE_ID = "org.bettermost.mobile";
const DEFAULT_PBXPROJ_PATH = NodePath.join(
  REPO_ROOT,
  "mobile/ios/Mattermost.xcodeproj/project.pbxproj",
);
const DEFAULT_INFO_PLIST_PATHS = [
  NodePath.join(REPO_ROOT, "mobile/ios/Mattermost/Info.plist"),
  NodePath.join(REPO_ROOT, "mobile/ios/NotificationService/Info.plist"),
  NodePath.join(REPO_ROOT, "mobile/ios/MattermostShare/Info.plist"),
];
const POSITIVE_INT_RE = /^[1-9]\d*$/;

function toBase64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function createAscJwt({
  keyId,
  issuerId,
  privateKeyPem,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!keyId) throw new Error("Missing App Store Connect key ID (APPLE_API_KEY_ID).");
  if (!issuerId) throw new Error("Missing App Store Connect issuer ID (APPLE_API_ISSUER).");
  if (!privateKeyPem) throw new Error("Missing App Store Connect private key PEM.");

  const header = toBase64Url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = toBase64Url(
    JSON.stringify({
      iss: issuerId,
      iat: nowSeconds,
      exp: nowSeconds + 15 * 60,
      aud: "appstoreconnect-v1",
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${toBase64Url(signature)}`;
}

export function readPbxprojMaxBuildNumber(pbxprojText) {
  let max = 0;
  for (const match of pbxprojText.matchAll(/\bCURRENT_PROJECT_VERSION\s*=\s*"?(\d+)"?\s*;/g)) {
    const value = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(value) && value > max) {
      max = value;
    }
  }
  return max;
}

export function readInfoPlistBuildNumber(plistText) {
  const match = plistText.match(/<key>CFBundleVersion<\/key>\s*<string>(\d+)<\/string>/);
  if (!match) return 0;
  const value = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

// App Store Connect lists an upload only minutes after it finishes, so the number of the
// last upload recorded by CI counts as already taken too.
export function computeNextBuildNumber({
  ascBuildNumbers = [],
  localMax = 0,
  lastUploaded = "",
  override = "",
}) {
  const trimmedOverride = String(override ?? "").trim();
  if (trimmedOverride !== "") {
    if (!POSITIVE_INT_RE.test(trimmedOverride)) {
      throw new Error(
        `Invalid build_number override "${trimmedOverride}": expected a positive integer.`,
      );
    }
    return trimmedOverride;
  }

  let maxBuild = Number.isSafeInteger(localMax) && localMax > 0 ? localMax : 0;
  for (const raw of [...ascBuildNumbers, lastUploaded]) {
    const trimmed = String(raw ?? "").trim();
    if (!POSITIVE_INT_RE.test(trimmed)) continue;
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(parsed) && parsed > maxBuild) {
      maxBuild = parsed;
    }
  }
  return String(maxBuild + 1);
}

async function ascJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`App Store Connect API ${response.status} for ${url}: ${body.slice(0, 500)}`);
  }
  return response.json();
}

export async function fetchAscBuildNumbers({
  bundleId,
  token,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
}) {
  const base = apiBaseUrl.replace(/\/+$/g, "");
  const appsUrl = `${base}/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`;
  const appsPayload = await ascJson(appsUrl, token, fetchImpl);
  const app = Array.isArray(appsPayload?.data) ? appsPayload.data[0] : undefined;
  if (!app?.id) {
    throw new Error(`No App Store Connect app found for bundleId "${bundleId}".`);
  }

  const versions = [];
  let buildsUrl = `${base}/v1/builds?filter[app]=${encodeURIComponent(app.id)}&sort=-uploadedDate&limit=200&fields[builds]=version`;
  while (buildsUrl) {
    const buildsPayload = await ascJson(buildsUrl, token, fetchImpl);
    const builds = Array.isArray(buildsPayload?.data) ? buildsPayload.data : [];
    for (const build of builds) {
      const version = build?.attributes?.version;
      if (typeof version === "string" && version.length > 0) {
        versions.push(version);
      }
    }
    const nextUrl = buildsPayload?.links?.next;
    buildsUrl = typeof nextUrl === "string" && nextUrl.length > 0 ? nextUrl : "";
  }
  return versions;
}

export function readLocalMaxBuildNumber({
  pbxprojPath = DEFAULT_PBXPROJ_PATH,
  infoPlistPaths = DEFAULT_INFO_PLIST_PATHS,
}) {
  let max = readPbxprojMaxBuildNumber(NodeFS.readFileSync(pbxprojPath, "utf8"));
  for (const plistPath of infoPlistPaths) {
    if (!NodeFS.existsSync(plistPath)) continue;
    const value = readInfoPlistBuildNumber(NodeFS.readFileSync(plistPath, "utf8"));
    if (value > max) max = value;
  }
  return max;
}

export async function resolveNextBuildNumber({
  bundleId = DEFAULT_BUNDLE_ID,
  pbxprojPath = DEFAULT_PBXPROJ_PATH,
  infoPlistPaths = DEFAULT_INFO_PLIST_PATHS,
  lastUploaded = "",
  override = "",
  localOnly = false,
  keyId,
  issuerId,
  privateKeyPem,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  nowSeconds,
}) {
  const trimmedOverride = String(override ?? "").trim();
  if (trimmedOverride !== "") {
    return computeNextBuildNumber({ override: trimmedOverride });
  }

  const localMax = readLocalMaxBuildNumber({ pbxprojPath, infoPlistPaths });
  if (localOnly) {
    return computeNextBuildNumber({ localMax, lastUploaded });
  }

  const token = createAscJwt({ keyId, issuerId, privateKeyPem, nowSeconds });
  const ascBuildNumbers = await fetchAscBuildNumbers({
    bundleId,
    token,
    fetchImpl,
    apiBaseUrl,
  });
  return computeNextBuildNumber({ ascBuildNumbers, localMax, lastUploaded });
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    if (key === "local-only") {
      parsed[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    parsed[key] = value;
    i += 1;
  }
  return parsed;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const bundleId = args["bundle-id"] ?? process.env.ASC_BUNDLE_ID ?? DEFAULT_BUNDLE_ID;
  const pbxprojPath = args.pbxproj ?? process.env.PBXPROJ_PATH ?? DEFAULT_PBXPROJ_PATH;
  const override = args.override ?? process.env.BUILD_NUMBER_OVERRIDE ?? "";
  const lastUploaded = args["last-uploaded"] ?? process.env.LAST_UPLOADED_BUILD ?? "";
  const localOnly = Boolean(args["local-only"] || process.env.ASC_LOCAL_ONLY === "1");
  const keyId = args["key-id"] ?? process.env.APPLE_API_KEY_ID ?? "";
  const issuerId = args["issuer-id"] ?? process.env.APPLE_API_ISSUER ?? "";
  const keyPath = args["key-path"] ?? process.env.APPLE_API_KEY_PATH ?? "";
  const privateKeyPem = keyPath
    ? NodeFS.readFileSync(keyPath, "utf8")
    : (process.env.APPLE_API_KEY ?? "");

  const nextBuild = await resolveNextBuildNumber({
    bundleId,
    pbxprojPath,
    lastUploaded,
    override,
    localOnly,
    keyId,
    issuerId,
    privateKeyPem,
  });
  process.stdout.write(`${nextBuild}\n`);
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
