import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    ".kilo/**",
    // Cloudflare build output and generated binding types:
    ".open-next/**",
    ".wrangler/**",
    "cloudflare-env.d.ts",
    // Separate projects with their own tooling, and a stale copy of the app (web/): not part of
    // the deployed root app, so root checks must not walk them.
    "web/**",
    "x402-server/**",
    "contracts/**",
    "lib/**",
    "pitch-deck/**",
  ]),
]);

export default eslintConfig;
