import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    DEFAULT_FRONTEND_ORIGIN,
    createCorsOriginHandler,
    normalizeOrigin,
    parseAllowedOrigins,
    validateEnv
} from "../src/config/env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("normalizeOrigin trims whitespace and strips trailing slashes", () => {
    assert.equal(
        normalizeOrigin("  https://pairr-code.vercel.app/// "),
        "https://pairr-code.vercel.app"
    );
    assert.equal(normalizeOrigin(null), "");
});

test("parseAllowedOrigins falls back to localhost when unset or blank", () => {
    assert.deepEqual(parseAllowedOrigins(undefined), [DEFAULT_FRONTEND_ORIGIN]);
    assert.deepEqual(parseAllowedOrigins("   "), [DEFAULT_FRONTEND_ORIGIN]);
});

test("parseAllowedOrigins supports comma-separated normalized origins", () => {
    assert.deepEqual(
        parseAllowedOrigins(
            "https://pairr-code.vercel.app/, http://localhost:5173/ , "
        ),
        ["https://pairr-code.vercel.app", "http://localhost:5173"]
    );
});

test("createCorsOriginHandler allows configured origins and no-origin requests only", () => {
    const handler = createCorsOriginHandler(() => [
        "https://pairr-code.vercel.app",
        "http://localhost:5173"
    ]);

    const check = (origin) =>
        new Promise((resolve, reject) => {
            handler(origin, (err, allowed) => {
                if (err) return reject(err);
                resolve(allowed);
            });
        });

    return Promise.all([
        check(undefined).then((ok) => assert.equal(ok, true)),
        check("https://pairr-code.vercel.app").then((ok) => assert.equal(ok, true)),
        check("https://pairr-code.vercel.app/").then((ok) => assert.equal(ok, true)),
        check("https://evil.example.com").then((ok) => assert.equal(ok, false))
    ]);
});

test("validateEnv throws when MONGO_URI or JWT_SECRET is missing", () => {
    assert.throws(
        () => validateEnv({ MONGO_URI: "", JWT_SECRET: "" }),
        /MONGO_URI.*JWT_SECRET/
    );
    assert.throws(
        () => validateEnv({ MONGO_URI: "mongodb://127.0.0.1/test" }),
        /JWT_SECRET/
    );
    assert.throws(
        () => validateEnv({ JWT_SECRET: "a".repeat(32) }),
        /MONGO_URI/
    );
    assert.doesNotThrow(() =>
        validateEnv({
            MONGO_URI: "mongodb://127.0.0.1/test",
            JWT_SECRET: "a".repeat(32)
        })
    );
});

test("Server.js imports dotenv/config as its very first import", () => {
    const serverSrc = fs.readFileSync(
        path.resolve(__dirname, "../Server.js"),
        "utf8"
    );
    const firstNonEmptyLine = serverSrc
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
    assert.equal(firstNonEmptyLine, 'import "dotenv/config";');
});
