import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const inventory = JSON.parse(
  execFileSync("npm", ["sbom", "--sbom-format=spdx"], { encoding: "utf8" }),
);
const rows = inventory.packages
  .filter(
    (p) => !["solvahana", "@solvahana/api", "@solvahana/core"].includes(p.name),
  )
  .map((p) => {
    if (!p.licenseDeclared || p.licenseDeclared === "NOASSERTION")
      throw Error("Review license for " + p.name);
    return `| [${p.name}](https://www.npmjs.com/package/${p.name}/v/${p.versionInfo}) | ${p.versionInfo} | ${p.licenseDeclared} |`;
  })
  .sort();
writeFileSync(
  "THIRD_PARTY_NOTICES.md",
  `# Third-party notices

SolVahana source is licensed under Apache-2.0. The projects listed for evaluation in the SRS are references only. No portfolio code was identified as imported in this release. The SDK has no runtime dependencies.

The following npm packages are installed separately for the application, build or tests. Each remains under its own license and copyright notices. Follow the package links for upstream sources and terms. Retain upstream license files and notices when redistributing dependencies. This inventory covers the installed platform. Optional packages can differ by OS and CPU.

| Package | Version | Declared SPDX license |
| --- | --- | --- |
${rows.join("\n")}
`,
);
