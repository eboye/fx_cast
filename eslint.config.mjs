import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import svelte from "eslint-plugin-svelte";
import globals from "globals";
import tseslint from "typescript-eslint";

const tsRules = {
    "@typescript-eslint/no-empty-interface": "error",
    "@typescript-eslint/no-explicit-any": "off",
    "@typescript-eslint/explicit-module-boundary-types": "off",
    "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrors: "none" }
    ],
    "@typescript-eslint/ban-ts-comment": "off",
    "@typescript-eslint/no-this-alias": ["error", { allowedNames: ["this_"] }]
};

export default defineConfig([
    {
        ignores: ["**/node_modules/**", "**/dist/**", "**/build/**"]
    },
    js.configs.recommended,
    {
        rules: {
            "no-useless-escape": "off",
            "no-prototype-builtins": "off",
            "no-async-promise-executor": "off",
            "no-console": ["error", { allow: ["info", "warn", "error"] }]
        }
    },
    {
        files: ["**/*.js", "**/*.cjs", "**/*.mjs"],
        languageOptions: { globals: globals.node }
    },
    {
        files: ["**/*.ts", "extension/**/*.svelte"],
        extends: [tseslint.configs.recommended],
        rules: tsRules
    },
    {
        files: ["extension/**/*.svelte"],
        extends: [svelte.configs["flat/base"]],
        languageOptions: {
            parserOptions: {
                parser: tseslint.parser,
                extraFileExtensions: [".svelte"]
            }
        },
        rules: {
            "no-undef": "off",
            "no-inner-declarations": "off",
            "no-self-assign": "off",
            // `$:` reactive blocks re-run, so their assignments are read later
            "no-useless-assignment": "off",
            "@typescript-eslint/no-unused-vars": [
                "error",
                {
                    argsIgnorePattern: "^_",
                    varsIgnorePattern: "^\\$\\$",
                    caughtErrors: "none"
                }
            ]
        }
    },
    prettier,
    // After eslint-config-prettier, which would otherwise turn these off
    {
        rules: {
            "semi": ["error", "always"],
            "no-multiple-empty-lines": ["error", { max: 2 }]
        }
    }
]);
