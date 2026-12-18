import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createAscJwt } from "./asc-next-build-number.mjs";

// Bettermost Chat and its external irk group. Never target another group by name.
const app = "6844403728";
const group = "dc44644b-7b01-4a60-bd72-68dd7506a085";

async function request(path, method = "GET", data) {
  const token = createAscJwt({
    keyId: process.env.APPLE_API_KEY_ID,
    issuerId: process.env.APPLE_API_ISSUER,
    privateKeyPem: process.env.APPLE_API_KEY,
  });
  const response = await fetch("https://api.appstoreconnect.apple.com/v1/" + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: data && JSON.stringify({ data }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(method + " " + path + " " + response.status + " " + await response.text());
  if (response.status !== 204) return response.json();
}

async function list(path, api) {
  const items = [];
  const base = "https://api.appstoreconnect.apple.com/v1/";
  while (path) {
    const { data, links } = await api(path);
    items.push(...data);
    if (!links?.next) break;
    if (!links.next.startsWith(base)) throw new Error("Unexpected pagination URL");
    path = links.next.slice(base.length);
  }
  return items;
}

export async function marketingVersion(local, cached, api = request) {
  const releases = await list("preReleaseVersions?filter[app]=" + app + "&filter[platform]=IOS&limit=200", api);
  const versions = [local, cached, ...releases.map(item => item.attributes.version)].filter(Boolean);
  const normalized = versions.map(version => {
    if (!/^\d+(\.\d+){0,2}$/.test(version)) throw new Error("Invalid iOS version: " + version);
    return (version + ".0.0").split(".").slice(0, 3).join(".");
  });
  return normalized.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
}

async function internalGroup(api, id) {
  const groups = await list("apps/" + app + "/betaGroups?limit=200", api);
  const matches = groups.filter(g => g.attributes.isInternalGroup && (!id || g.id === id));
  if (matches.length !== 1) {
    throw new Error("Set IOS_INTERNAL_GROUP_ID to one internal group for Bettermost Chat. Internal IDs: " +
      groups.filter(g => g.attributes.isInternalGroup).map(g => g.id).join(", "));
  }
  return matches[0];
}

export async function distribute(version, number, api = request, sleep = delay, audience = "external", id = "") {
  if (!["internal", "external"].includes(audience)) throw new Error("Unknown audience");
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[1-9]\d*$/.test(number)) {
    throw new Error("Expected the uploaded version and build number");
  }
  const internal = audience === "internal" ? await internalGroup(api, id) : null;
  const target = internal?.id ?? group;
  const query = new URLSearchParams({
    "filter[app]": app,
    "filter[version]": number,
    "filter[preReleaseVersion.version]": version,
    "filter[preReleaseVersion.platform]": "IOS",
    include: "buildBetaDetail",
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    if (attempt) await sleep(30000);
    const { data, included } = await api("builds?" + query);
    if (data.length > 1) throw new Error("Ambiguous TestFlight build");
    const build = data[0];
    if (!build || build.attributes.processingState === "PROCESSING") continue;
    if (build.attributes.processingState !== "VALID" || build.attributes.expired) {
      throw new Error("Unavailable build " + number + " (" + build.attributes.processingState + ")");
    }
    const detail = included?.find(item => item.type === "buildBetaDetails");
    const field = internal ? "internalBuildState" : "externalBuildState";
    const state = detail?.attributes[field];
    if (!state || state === "PROCESSING") continue;
    const allowed = ["READY_FOR_BETA_TESTING", "IN_BETA_TESTING"];
    if (!internal) allowed.push("READY_FOR_BETA_SUBMISSION", "WAITING_FOR_BETA_REVIEW", "IN_BETA_REVIEW", "BETA_APPROVED");
    if (!allowed.includes(state)) throw new Error(audience + " testing blocked: " + state);

    const membership = new URLSearchParams(query);
    membership.set("filter[betaGroups]", target);
    const readMembership = async () => {
      const response = await api("builds?" + membership);
      if (response.data.some(item => item.id === build.id)) {
        return response.included?.find(item => item.type === "buildBetaDetails")?.attributes[field];
      }
    };
    const ref = { type: "builds", id: build.id };
    if (!internal && !detail.attributes.autoNotifyEnabled) {
      await api("buildBetaDetails/" + detail.id, "PATCH", {
        type: detail.type, id: detail.id, attributes: { autoNotifyEnabled: true },
      });
    }
    if (!internal && state === "READY_FOR_BETA_SUBMISSION") {
      await api("betaAppReviewSubmissions", "POST", {
        type: "betaAppReviewSubmissions", relationships: { build: { data: ref } },
      });
    }
    if (!internal?.attributes.hasAccessToAllBuilds && !(await readMembership())) {
      await api("betaGroups/" + target + "/relationships/builds", "POST", [ref]);
    }
    for (let retry = 0; retry < 12; retry++) {
      if (retry) await sleep(5000);
      const current = await readMembership();
      if (!current || current === "PROCESSING") continue;
      if (!allowed.includes(current)) throw new Error(audience + " testing blocked: " + current);
      return current;
    }
    throw new Error("Could not verify build membership for " + target);
  }
  throw new Error("Timed out waiting for Apple to process build " + number);
}

if (import.meta.main) {
  const env = process.env;
  if (process.argv[2] === "version") {
    console.log(await marketingVersion(env.LOCAL_VERSION, env.LAST_UPLOADED_VERSION));
  } else {
    const audience = env.AUDIENCE || "external";
    const state = await distribute(env.MARKETING_VERSION, env.BUILD_NUMBER, request, delay, audience, env.IOS_INTERNAL_GROUP_ID);
    const label = audience === "internal" ? "Internal" : "External (irk)";
    const line = label + " — " + env.MARKETING_VERSION + " (" + env.BUILD_NUMBER + ") — " + state;
    console.log(line);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, line + "\n");
  }
}
