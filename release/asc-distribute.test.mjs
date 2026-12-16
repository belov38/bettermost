import assert from "node:assert/strict";
import test from "node:test";
import { distribute } from "./asc-distribute.mjs";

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
    method ? writes.push(path) : result("WAITING_FOR_BETA_REVIEW"));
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
