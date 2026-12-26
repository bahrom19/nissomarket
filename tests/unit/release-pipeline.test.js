"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "..");
const release = fs.readFileSync(path.join(root, ".github", "workflows", "release-production.yml"), "utf8");
const validation = fs.readFileSync(path.join(root, ".github", "workflows", "staging-container-validation.yml"), "utf8");
const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");
const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");

function workflowSection(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, `missing workflow section start: ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing workflow section end: ${endMarker}`);
  return text.slice(start, end);
}

test("release workflow is triggered only by release-* tags", () => {
  const trigger = release.split("\npermissions:")[0];
  assert.match(trigger, /on:\n  push:\n    tags:\n      - 'release-\*'/);
  assert.doesNotMatch(trigger, /workflow_dispatch|branches:/);
  assert.doesNotMatch(release, /git tag|git push --tags/);
});

test("release jobs preserve exact SHA dependency and manual production environment", () => {
  assert.match(release, /validate:\n    uses: \.\/\.github\/workflows\/staging-container-validation\.yml/);
  assert.match(release, /staging:\n[\s\S]*?needs: validate/);
  assert.match(release, /production:\n[\s\S]*?needs: staging/);
  assert.match(release, /if: needs\.staging\.result == 'success'/);
  assert.match(release, /EXPECTED_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(release, /environment:\n      name: "Nissomarket Production \/ production"/);
  assert.match(release, /serviceInstanceDeployV2/);
  assert.match(release, /commitSha=\$EXPECTED_SHA/g);
  assert.match(release, /required_reviewers/);
  assert.match(release, /can_admins_bypass == false/);
  assert.match(release, /--state-file "\$state_file"/);
  assert.match(release, /permissions:\n  contents: read\n  actions: read/);

  const production = release.slice(release.indexOf("  production:"));
  const approvalGuard = production.indexOf("Require Production Environment approval");
  const stagingProof = production.indexOf("Require release tag, Production token and Staging proof");
  const productionSchema = production.indexOf("Read Production schema state before deploy");
  const productionDeploy = production.indexOf("serviceInstanceDeployV2", productionSchema);
  assert.ok(approvalGuard > 0 && approvalGuard < productionDeploy);
  assert.ok(stagingProof > approvalGuard && stagingProof < productionDeploy);
  assert.ok(productionSchema > stagingProof && productionSchema < productionDeploy);
});

test("release workflow fails closed for missing tokens and incomplete Staging proof", () => {
  assert.match(release, /Environment secret RAILWAY_TOKEN is missing/);
  assert.match(release, /Environment secret STAGING_RAILWAY_TOKEN is missing/);
  assert.match(release, /latestDeployment\.meta\.commitHash == \$sha/);
  assert.match(release, /needs\.staging\.outputs\.deployment_id/);
  assert.match(release, /Staging deployment ended with status/);
  assert.match(release, /Production Environment approval/);
});

test("release jobs split Staging and Production credentials without cross-use", () => {
  const staging = workflowSection(release, "  staging:", "  production:");
  const production = release.slice(release.indexOf("  production:"));
  assert.ok(production.length > 0);

  assert.match(staging, /environment:\n      name: "Nissomarket Staging \/ production"/);
  assert.match(production, /environment:\n      name: "Nissomarket Production \/ production"/);

  const stagingSecrets = [...staging.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
  const productionSecrets = [...production.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(stagingSecrets)].sort(), ["RAILWAY_TOKEN"]);
  assert.deepEqual([...new Set(productionSecrets)].sort(), ["RAILWAY_TOKEN", "STAGING_RAILWAY_TOKEN"]);
  assert.equal((production.match(/secrets\.STAGING_RAILWAY_TOKEN/g) || []).length, 1);
  assert.doesNotMatch(staging, /STAGING_RAILWAY_TOKEN/);

  const stagingDeploy = workflowSection(
    staging,
    "Deploy exact commit SHA to Staging",
    "Verify Staging deployment metadata and terminal success"
  );
  assert.match(stagingDeploy, /RAILWAY_TOKEN: \$\{\{ secrets\.RAILWAY_TOKEN \}\}/);
  assert.doesNotMatch(stagingDeploy, /STAGING_RAILWAY_TOKEN/);

  const productionSchema = workflowSection(
    production,
    "Read Production schema state before deploy",
    "Deploy exact commit SHA to Production"
  );
  assert.doesNotMatch(productionSchema, /STAGING_RAILWAY_TOKEN/);

  const productionDeploy = workflowSection(
    production,
    "Deploy exact commit SHA to Production",
    "Verify Production deployment metadata and terminal success"
  );
  assert.match(productionDeploy, /RAILWAY_TOKEN: \$\{\{ secrets\.RAILWAY_TOKEN \}\}/);
  assert.doesNotMatch(productionDeploy, /STAGING_RAILWAY_TOKEN/);

  const proofStart = production.indexOf("Require release tag, Production token and Staging proof");
  const proofEnd = production.indexOf("Recheck Staging health after manual approval");
  assert.ok(proofStart >= 0 && proofEnd > proofStart);
  assert.doesNotMatch(production.slice(0, proofStart), /STAGING_RAILWAY_TOKEN/);
  assert.doesNotMatch(
    production.slice(0, proofStart) + production.slice(proofEnd),
    /STAGING_RAILWAY_TOKEN/
  );
  const proof = production.slice(proofStart, proofEnd);
  assert.match(proof, /STAGING_RAILWAY_TOKEN: \$\{\{ secrets\.STAGING_RAILWAY_TOKEN \}\}/);
  assert.match(proof, /RAILWAY_TOKEN="\$STAGING_RAILWAY_TOKEN" railway api/);
  assert.match(proof, /if \[ -z "\$\{RAILWAY_TOKEN:-\}" \]/);
  assert.match(proof, /if \[ -z "\$\{STAGING_RAILWAY_TOKEN:-\}" \]/);
});

test("validation workflow remains strict for the old branch and adds tag provenance", () => {
  assert.match(validation, /workflow_call:/);
  assert.match(validation, /if: github\.ref_name == 'release\/staging-p0-22b7' \|\| github\.ref_type == 'tag'/);
  assert.match(validation, /git merge-base --is-ancestor HEAD FETCH_HEAD/);
  assert.match(validation, /Verify exact source and workflow-only delta/);
  assert.match(validation, /if: github\.ref_name == 'release\/staging-p0-22b7'\n        shell: bash/);
});

test("the image performs the read-only schema preflight before app startup", () => {
  const startup = entrypoint.indexOf("node /app/scripts/check-schema.js");
  const chown = entrypoint.indexOf("chown -R node:node");
  assert.ok(startup > 0);
  assert.ok(chown > startup, "schema preflight must run before volume ownership writes");
  assert.match(dockerfile, /scripts\/check-schema\.js/);
});
