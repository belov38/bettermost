import assert from "node:assert/strict";
import test from "node:test";
import { distribute, marketingVersion } from "./asc-distribute.mjs";

function result(externalBuildState, autoNotifyEnabled = true) {
  return {
    data: [{ id: "selected", attributes: { processingState: "VALID" } }],
    included: [{
      id: "detail", type: "buildBetaDetails",
      attributes: { externalBuildState, autoNotifyEnabled },
    }],
  };
}

test("wait for the exact upload, enable notifications and submit it to irk", async () => {
  const reads = [{ data: [] }, result("PROCESSING"), result("READY_FOR_BETA_SUBMISSION", false)];
  const writes = [];
  await distribute("0.3.3", "860", async (path, method, body) => {
    if (method) return writes.push([path, method, body]);
    const params = new URLSearchParams(path.split("?")[1]);
    assert.equal(params.get("filter[version]"), "860");
    assert.equal(params.get("filter[preReleaseVersion.version]"), "0.3.3");
    assert.equal(params.get("filter[app]"), "6844403728");
    if (params.has("filter[betaGroups]")) {
      assert.equal(params.get("filter[betaGroups]"), "dc44644b-7b01-4a60-bd72-68dd7506a085");
      return writes.length === 3 ? result("WAITING_FOR_BETA_REVIEW") : { data: [] };
    }
    return reads.shift();
  }, async () => {});
  assert.deepEqual(writes.map(([path]) => path), [
    "buildBetaDetails/detail", "betaAppReviewSubmissions",
    "betaGroups/dc44644b-7b01-4a60-bd72-68dd7506a085/relationships/builds",
  ]);
  assert.equal(writes[0][2].attributes.autoNotifyEnabled, true);
  assert.equal(writes[1][2].relationships.build.data.id, "selected");
  assert.deepEqual(writes[2][2], [{ type: "builds", id: "selected" }]);
});

test("retry after submission only assigns the group", async () => {
  const writes = [];
  await distribute("0.3.3", "860", async (path, method) =>
    method ? writes.push(path) : decodeURIComponent(path).includes("filter[betaGroups]") && !writes.length ?
      { data: [] } : result("WAITING_FOR_BETA_REVIEW"));
  assert.equal(writes.length, 1);
  assert.match(writes[0], /relationships\/builds$/);
});

test("blocked or missing uploads never trigger writes", async () => {
  for (const [response, error] of [
    [result("MISSING_EXPORT_COMPLIANCE"), /MISSING_EXPORT_COMPLIANCE/],
    [result("BETA_REJECTED"), /BETA_REJECTED/],
    [{ data: [] }, /Timed out/],
  ]) {
    await assert.rejects(distribute("0.3.3", "860", async (_, method) => {
      assert.equal(method, undefined);
      return response;
    }, async () => {}), error);
  }
});

test("internal distribution runs independently of external review and verifies membership", async () => {
  const writes = [];
  const build = result("BETA_REJECTED");
  build.included[0].attributes.internalBuildState = "IN_BETA_TESTING";
  const api = async (path, method) => {
    if (method) return writes.push(path);
    if (path.startsWith("apps/")) return { data: [{ id: "staff", attributes: { isInternalGroup: true } }] };
    if (decodeURIComponent(path).includes("filter[betaGroups]=staff") && !writes.length) return { data: [] };
    return build;
  };
  assert.equal(await distribute("0.3.7", "877", api, async () => {}, "internal"), "IN_BETA_TESTING");
  await distribute("0.3.7", "877", api, async () => {}, "internal");
  assert.deepEqual(writes, ["betaGroups/staff/relationships/builds"]);
});

test("never guess between internal groups or accept an external group as internal", async () => {
  const api = async () => ({ data: ["first", "second", "irk"].map(id => ({
    id, attributes: { isInternalGroup: id !== "irk" },
  })) });
  for (const id of ["", "irk"]) {
    await assert.rejects(distribute("0.3.7", "877", api, async () => {}, "internal", id), /IOS_INTERNAL_GROUP_ID/);
  }
});

test("automatic uploads preserve the highest iOS version across pages and cached uploads", async () => {
  const pages = [
    { data: [{ attributes: { version: "0.3.7" } }], links: { next: "https://api.appstoreconnect.apple.com/v1/preReleaseVersions?cursor=x" } },
    { data: [{ attributes: { version: "0.3.10" } }] },
  ];
  assert.equal(await marketingVersion("0.2.1", "", async () => pages.shift()), "0.3.10");
  assert.equal(await marketingVersion("0.2.1", "0.4.0", async () => ({ data: [] })), "0.4.0");
});

test("automatic internal distribution waits for Apple without writing", async () => {
  const response = result("PROCESSING");
  response.included[0].attributes.internalBuildState = "IN_BETA_TESTING";
  let checks = 0;
  const api = async (path, method) => {
    assert.equal(method, undefined);
    if (path.startsWith("apps/")) return { data: [
      { id: "staff", attributes: { isInternalGroup: true, hasAccessToAllBuilds: true } },
      { id: "other", attributes: { isInternalGroup: true } },
    ] };
    if (decodeURIComponent(path).includes("filter[betaGroups]=staff") && ++checks === 1) return { data: [] };
    return response;
  };
  await distribute("0.3.7", "877", api, async () => {}, "internal", "staff");
  assert.equal(checks, 2);
});

test("assignment without confirmed membership fails even when Apple accepted the write", async () => {
  const api = async (path, method) => {
    if (method) return;
    return decodeURIComponent(path).includes("filter[betaGroups]") ? { data: [] } : result("IN_BETA_REVIEW");
  };
  await assert.rejects(distribute("0.3.7", "877", api, async () => {}), /verify build membership/);
});
