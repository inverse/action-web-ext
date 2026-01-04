// src/index.js
import * as core2 from "@actions/core";

// src/action.js
import path from "path";
import fs from "fs";
import JSZip from "jszip";
import webExt from "web-ext";
import { consoleStream } from "web-ext/util/logger";
import * as github from "@actions/github";
import * as core from "@actions/core";
var KNOWN_LICENSES = /* @__PURE__ */ new Set([
  "all-rights-reserved",
  "MPL-2.0",
  "Apache-2.0",
  "GPL-2.0-only",
  "GPL-3.0-only",
  "LGPL-2.1-only",
  "LGPL-3.0-only",
  "AGPL-3.0-only",
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "Unlicense"
]);
async function getManifest(xpi) {
  try {
    let data = await fs.promises.readFile(xpi);
    let zip = await JSZip.loadAsync(data);
    let manifest = await zip.file("manifest.json").async("string");
    return JSON.parse(manifest);
  } catch (e) {
    throw new Error(`Could not parse manifest from ${xpi}: ${e}`, { cause: e });
  }
}
var WebExtAction = class {
  constructor(options) {
    this.options = options;
    if (this.options.verbose) {
      consoleStream.makeVerbose();
    }
  }
  async run(cmd, ...args) {
    let runner = this["cmd_" + cmd];
    if (typeof runner != "function") {
      throw new Error(`The command ${cmd} does not exist`);
    }
    return runner.apply(this, args);
  }
  async cmd_lint() {
    function linterToAnnotationProperty(data) {
      return {
        title: data.message,
        file: data.file,
        startLine: data.line || 1,
        startColumn: data.column
      };
    }
    function linterToString(message) {
      let prefix = message._type[0].toUpperCase() + message._type.substr(1);
      return `${prefix}: ${message.file}${":" + (message.line || "")} - ${message.message}`;
    }
    let results = await webExt.cmd.lint({
      sourceDir: this.options.sourceDir,
      artifactsDir: this.options.artifactsDir,
      selfHosted: this.options.channel == "unlisted",
      output: this.options.verbose ? "text" : "none",
      ignoreFiles: this.options.ignoreFiles
    }, {
      shouldExitProgram: false
    });
    let annotations = results.errors.concat(results.warnings).concat(results.notices);
    if (annotations.length > 10) {
      core[annotations[9]._type]("Only the first 9 linting messages are shown, please fix them first");
      console.log(annotations.map(linterToString).join("\n") + "\n");
      annotations.splice(9);
    }
    for (let message of annotations) {
      core[message._type](message.description, linterToAnnotationProperty(message));
    }
    let summary = results.summary;
    let summaryLine = `${summary.errors} Errors, ${summary.warnings} Warnings, ${summary.notices} Notices`;
    if (results.errors.length) {
      throw new Error(summaryLine);
    } else {
      console.log(summaryLine);
    }
  }
  async cmd_build() {
    let results = await webExt.cmd.build({
      sourceDir: this.options.sourceDir,
      artifactsDir: this.options.artifactsDir,
      filename: this.options.extensionFilenameTemplate || void 0,
      overwriteDest: true,
      ignoreFiles: this.options.ignoreFiles
    }, {
      showReadyMessage: false,
      shouldExitProgram: false
    });
    return {
      target: results.extensionPath,
      name: path.basename(results.extensionPath)
    };
  }
  async cmd_sign() {
    let isFile = await fs.promises.stat(this.options.sourceDir).then((stats) => stats.isFile(), (e) => false);
    if (!isFile) {
      throw new Error("You must pass the zip/xpi add-on file to the sign command");
    }
    let manifest = await getManifest(this.options.sourceDir);
    let id;
    try {
      id = manifest.browser_specific_settings.gecko.id;
    } catch (e) {
      try {
        id = manifest.applications.gecko.id;
      } catch (err) {
      }
    }
    if (!id) {
      throw new Error("Must specify an add-on id in the manifest at browser_specific_settings.gecko.id");
    }
    let metaDataJson = {};
    if (this.options.metaDataFile) {
      try {
        metaDataJson = JSON.parse(await fs.promises.readFile(this.options.metaDataFile, { encoding: "utf-8" }));
      } catch (e) {
        throw new Error(`Could not parse metadata file ${this.options.metaDataFile}: ${e}`, { cause: e });
      }
    }
    let defaultLocale = metaDataJson.default_locale || "en-US";
    if (this.options.approvalNotes) {
      metaDataJson.version ??= {};
      metaDataJson.version.approval_notes = this.options.approvalNotes;
    }
    if (this.options.releaseNotes) {
      metaDataJson.version ??= {};
      metaDataJson.version.release_notes = {
        [defaultLocale]: this.options.releaseNotes
      };
    }
    if (this.options.license) {
      if (KNOWN_LICENSES.has(this.options.license)) {
        if (this.options.licenseFile) {
          throw new Error(`License ${this.options.license} is a known license, you cannot pass a license file`);
        }
        metaDataJson.version.license = this.options.license;
      } else {
        if (!this.options.licenseFile) {
          throw new Error(`License ${this.options.license} is not a known license, you need to pass the licenseFile option`);
        }
        metaDataJson.version.custom_license = {
          name: {
            [defaultLocale]: this.options.license
          },
          text: {
            [defaultLocale]: await fs.promises.readFile(this.options.licenseFile, { encoding: "utf-8" })
          }
        };
      }
    }
    let tmpdir = await fs.promises.mkdtemp(path.join(process.env.RUNNER_TEMP, "action-web-ext-"));
    console.log(`Signing ${manifest.name} ${manifest.version}...`);
    if (this.options.verbose) {
      console.log("Passing the following metadata:", JSON.stringify(metaDataJson, null, 2));
    }
    let result;
    let uploadUuid;
    try {
      result = await webExt.cmd.sign({
        apiKey: this.options.apiKey,
        apiSecret: this.options.apiSecret,
        apiUrlPrefix: this.options.apiUrlPrefix,
        timeout: this.options.timeout,
        id,
        artifactsDir: this.options.artifactsDir,
        channel: this.options.channel,
        amoMetadata: metaDataJson,
        uploadSourceCode: this.options.sourceCode
      }, {
        shouldExitProgram: false
      });
      try {
        let uuidPath = path.join(tmpdir, ".amo-upload-uuid");
        if (await fs.promises.access(uuidPath).then(() => true, () => false)) {
          uploadUuid = JSON.parse(await fs.promises.readFile(uuidPath, { encoding: "utf-8" }));
        }
      } catch (e) {
      }
    } catch (e) {
      if (e.message.includes("The XPI was processed but no signed files were found") && this.options.apiUrlPrefix.includes("thunderbird")) {
        core.warning("You are signing for Thunderbird, which currently doesn't have signing enabled.");
        return { addon_id: id, target: this.options.sourceDir };
      } else {
        throw e;
      }
    }
    if (result.downloadedFiles) {
      console.log("Downloaded these files: " + result.downloadedFiles);
      return {
        addon_id: result.id,
        target: path.join(this.options.artifactsDir, result.downloadedFiles[0]),
        name: result.downloadedFiles[0],
        upload: uploadUuid?.uploadUuid,
        channel: uploadUuid?.channel,
        crcHash: uploadUuid?.xpiCrcHash
      };
    } else if (result.errorCode == "ADDON_NOT_AUTO_SIGNED") {
      core.warning("The add-on passed validation, but was not auto-signed (listed, or held for manual review)");
      return {
        addon_id: result.id,
        target: null,
        name: null,
        upload: uploadUuid?.uploadUuid,
        channel: uploadUuid?.channel,
        crcHash: uploadUuid?.xpiCrcHash
      };
    } else {
      console.error(result);
      throw new Error(`The signing process has failed (${result.errorCode}): ${result.errorDetails}`);
    }
  }
};

// src/index.js
function mask(value) {
  if (value) {
    console.log("::add-mask::" + value);
  }
  return value;
}
function getJSONInput(name, options, defaultValue) {
  let value = core2.getInput(name, options);
  if (!value && defaultValue !== void 0) {
    return defaultValue;
  }
  try {
    return JSON.parse(value);
  } catch (e) {
    throw new Error(`Could not parse JSON value ${name}: ${e}`, { cause: e });
  }
}
async function main() {
  let action = new WebExtAction({
    // Common options
    sourceDir: core2.getInput("source", { required: true }),
    artifactsDir: core2.getInput("artifacts"),
    channel: core2.getInput("channel"),
    verbose: process.env.RUNNER_DEBUG || core2.getInput("verbose") == "true",
    ignoreFiles: getJSONInput("ignoreFiles", null, []),
    // Build options
    extensionFilenameTemplate: core2.getInput("filename"),
    // Linting options
    token: process.env.GITHUB_TOKEN,
    // Signing options
    metaDataFile: core2.getInput("metaDataFile"),
    approvalNotes: core2.getInput("approvalNotes"),
    releaseNotes: core2.getInput("releaseNotes"),
    license: core2.getInput("license"),
    licenseFile: core2.getInput("licenseFile"),
    sourceCode: core2.getInput("sourceCode"),
    apiKey: mask(core2.getInput("apiKey")),
    apiSecret: mask(core2.getInput("apiSecret")),
    apiUrlPrefix: core2.getInput("apiUrlPrefix"),
    timeout: core2.getInput("timeout")
  });
  let output = await action.run(core2.getInput("cmd", { required: true }));
  for (let [key, value] of Object.entries(output || {})) {
    core2.setOutput(key, value);
  }
}
main().catch((err) => {
  core2.setFailed(err);
  console.log(err);
});
