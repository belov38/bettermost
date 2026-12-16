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

export async function distribute(version, number, api = request, sleep = delay) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[1-9]\d*$/.test(number)) {
    throw new Error("Expected the uploaded version and build number");
  }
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
    const state = detail?.attributes.externalBuildState;
    if (!state || state === "PROCESSING") continue;
    if (!["READY_FOR_BETA_SUBMISSION", "WAITING_FOR_BETA_REVIEW", "IN_BETA_REVIEW",
      "BETA_APPROVED", "READY_FOR_BETA_TESTING", "IN_BETA_TESTING"].includes(state)) {
      throw new Error("Check external testing in App Store Connect for " + number + " (" + state + ")");
    }
    if (!detail.attributes.autoNotifyEnabled) {
      await api("buildBetaDetails/" + detail.id, "PATCH", {
        type: detail.type, id: detail.id, attributes: { autoNotifyEnabled: true },
      });
    }
    const ref = { type: "builds", id: build.id };
    if (state === "READY_FOR_BETA_SUBMISSION") {
      await api("betaAppReviewSubmissions", "POST", {
        type: "betaAppReviewSubmissions", relationships: { build: { data: ref } },
      });
    }
    await api("betaGroups/" + group + "/relationships/builds", "POST", [ref]);
    console.log("Assigned " + version + " (" + number + ") to irk. Initial state " + state);
    return;
  }
  throw new Error("Timed out waiting for Apple to process build " + number);
}

if (import.meta.main) await distribute(process.env.MARKETING_VERSION, process.env.BUILD_NUMBER);
