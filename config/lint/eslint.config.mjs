import js from "@eslint/js";
import tseslint from "typescript-eslint";
import vue from "eslint-plugin-vue";
import vueParser from "vue-eslint-parser";
import sonarjs from "eslint-plugin-sonarjs";
import globals from "globals";

const code = ["**/*.{js,mjs,cjs,ts,mts,cts,vue}"];
const tsCode = ["**/*.{ts,mts,cts,vue}"];

export default [
  {
    ignores: [
      "**/node_modules/**", "**/dist/**", "**/build/**", "**/coverage/**",
      "**/test/**", "**/tests/**", "**/__tests__/**", "**/test-support/**",
      "**/fixtures/**", "**/__fixtures__/**", "**/__mocks__/**",
      "**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,vue}",
      "**/{test,spec}.*", "**/*.test.*", "**/*.spec.*",
      "**/vendor/**", "**/vendors/**", "**/third-party/**", "**/third_party/**",
      "**/thirdparty/**", "**/*.min.*", "**/*.bundle.*",
      "**/generated/**", "**/*.generated.*", "**/*.d.{ts,mts,cts}",
      "shared/*.{mjs,cjs}", "apps/{api,realtime}/src/shared/*.cjs",
      "artifacts/**", "evidence/**", "tmp-*",
    ],
  },
  { ...js.configs.recommended, files: code },
  ...tseslint.configs.recommended.map(config => ({ ...config, files: tsCode })),
  ...vue.configs["flat/essential"],
  {
    files: ["**/*.vue"],
    languageOptions: {
      parser: vueParser,
      parserOptions: { parser: tseslint.parser },
    },
  },
  {
    files: ["src/**/*.{js,mjs,cjs,ts,mts,cts,vue}", "public/sw.js"],
    languageOptions: { globals: { ...globals.browser, ...globals.serviceworker } },
  },
  {
    files: ["apps/**/*.{js,mjs,cjs,ts,mts,cts}", "scripts/**/*.{js,mjs,cjs,ts,mts,cts}"],
    languageOptions: { globals: globals.node },
  },
  {
    files: code,
    plugins: { sonarjs },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      // Temporary rollout: report existing complexity debt without blocking CI.
      complexity: ["warn", 20],
      "sonarjs/cognitive-complexity": ["warn", 15],
      "max-lines": ["warn", { max: 1000, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["warn", { max: 100, skipBlankLines: true, skipComments: true }],
      "max-depth": ["warn", 4],
      "max-params": ["warn", 5],
      "no-unused-vars": ["error", { args: "all" }],
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-restricted-syntax": [
        "error",
        { selector: "CatchClause[body.body.length=0]", message: "Handle or propagate caught errors; do not silently swallow them." },
      ],
      "sonarjs/no-identical-conditions": "error",
    },
  },
  {
    files: tsCode,
    rules: {
      "no-unused-vars": "off",
      // Temporary rollout: restore error severity after the remaining debt is resolved.
      "@typescript-eslint/no-unused-vars": ["warn", { args: "all" }],
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
];
