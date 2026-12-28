import test from "node:test";
import assert from "node:assert/strict";
import {
    classifyJudge0Status,
    createExecutionService,
    getJudge0BaseUrl,
    validateExecutionInput
} from "../src/Services/executeServices.js";
import { createExecuteController } from "../src/Controllers/executeController.js";
import { MAX_CODE_BYTES, MAX_STDIN_BYTES } from "../src/config/env.js";
import { AppError } from "../src/utils/AppError.js";

const SAMPLE_LANGUAGES = [
    { id: 93, name: "JavaScript (Node.js 18.15.0)" },
    { id: 94, name: "TypeScript (5.0.3)" },
    { id: 71, name: "Python (3.8.1)" },
    { id: 91, name: "Java (JDK 17.0.6)" },
    { id: 54, name: "C++ (GCC 9.2.0)" },
    { id: 50, name: "C (GCC 9.2.0)" },
    { id: 95, name: "Go (1.18.5)" }
];

const silentLogger = { error() {}, warn() {}, log() {} };

test("getJudge0BaseUrl supports env override and strips trailing slashes", () => {
    assert.equal(getJudge0BaseUrl({}), "https://ce.judge0.com");
    assert.equal(
        getJudge0BaseUrl({ JUDGE0_BASE_URL: " https://judge0.internal/// " }),
        "https://judge0.internal"
    );
});

test("validateExecutionInput validates language, code, and stdin types and limits", () => {
    assert.throws(
        () => validateExecutionInput({ language: "ruby", code: "puts 1" }),
        (err) => err instanceof AppError && err.statusCode === 400
    );
    assert.throws(
        () => validateExecutionInput({ language: "python", code: 123 }),
        (err) => err instanceof AppError && err.statusCode === 400
    );
    assert.throws(
        () => validateExecutionInput({ language: "python", code: "   " }),
        (err) => err instanceof AppError && err.statusCode === 400
    );
    assert.throws(
        () => validateExecutionInput({ language: "python", code: "a".repeat(MAX_CODE_BYTES + 1) }),
        (err) => err instanceof AppError && err.statusCode === 413
    );
    assert.throws(
        () => validateExecutionInput({ language: "python", code: "print(1)", input: 99 }),
        (err) => err instanceof AppError && err.statusCode === 400
    );
    assert.throws(
        () =>
            validateExecutionInput({
                language: "python",
                code: "print(1)",
                input: "x".repeat(MAX_STDIN_BYTES + 1)
            }),
        (err) => err instanceof AppError && err.statusCode === 413
    );
});

test("classifyJudge0Status distinguishes accepted, compile, runtime, timeout, and internal errors", () => {
    assert.equal(classifyJudge0Status({ id: 3, description: "Accepted" }).errorType, "none");
    assert.equal(classifyJudge0Status({ id: 5, description: "Time Limit Exceeded" }).errorType, "timeout");
    assert.equal(classifyJudge0Status({ id: 6, description: "Compilation Error" }).errorType, "compile_error");
    assert.equal(classifyJudge0Status({ id: 11, description: "Runtime Error (NZEC)" }).errorType, "runtime_error");
    assert.equal(classifyJudge0Status({ id: 13, description: "Internal Error" }).errorType, "internal_error");
});

test("concurrent cold executions deduplicate /languages fetch and pass configured headers/timeouts", async () => {
    let getCalls = 0;
    let postCalls = 0;
    let lastPostConfig;

    const httpClient = {
        async get(url, config) {
            getCalls += 1;
            assert.equal(url, "https://runner.test/languages");
            assert.ok(config.timeout > 0 && config.timeout <= 6000);
            assert.equal(config.headers["X-RapidAPI-Key"], "demo-key");
            await new Promise((r) => setTimeout(r, 30));
            return { data: SAMPLE_LANGUAGES };
        },
        async post(url, body, config) {
            postCalls += 1;
            lastPostConfig = { url, body, config };
            return {
                data: {
                    stdout: "hello\n",
                    stderr: "warn: minor\n",
                    compile_output: null,
                    message: null,
                    status: { id: 3, description: "Accepted" },
                    time: "0.01",
                    memory: 3456
                }
            };
        }
    };

    const service = createExecutionService({
        httpClient,
        env: {
            JUDGE0_BASE_URL: "https://runner.test/",
            JUDGE0_API_KEY: "demo-key"
        },
        sleepFn: async () => {},
        logger: silentLogger
    });

    const [r1, r2] = await Promise.all([
        service.executeCode({ language: "c", code: "int main(){}", input: "" }),
        service.executeCode({ language: "cpp", code: "int main(){}", input: "" })
    ]);

    assert.equal(getCalls, 1);
    assert.equal(postCalls, 2);
    assert.equal(r1.stdout, "hello\n");
    assert.equal(r1.stderr, "warn: minor\n");
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.time, "0.01");
    assert.equal(r1.memory, 3456);
    assert.equal(r2.exitCode, 0);
    assert.ok(lastPostConfig.config.timeout > 0 && lastPostConfig.config.timeout <= 10000);
});

test("POST submission NEVER retries on ambiguous failures (timeout, 429, 502, 503, 504, ECONNRESET) and retries once on ECONNREFUSED", async () => {
    const nonRetryableCases = [
        { label: "timeout", makeErr: () => Object.assign(new Error("timeout"), { code: "ECONNABORTED" }), expectedStatus: 504, expectedType: "infrastructure_timeout" },
        { label: "429", makeErr: () => Object.assign(new Error("too many"), { response: { status: 429 } }), expectedStatus: 429, expectedType: "rate_limit" },
        { label: "502", makeErr: () => Object.assign(new Error("bad gateway"), { response: { status: 502 } }), expectedStatus: 503, expectedType: "infrastructure" },
        { label: "503", makeErr: () => Object.assign(new Error("unavailable"), { response: { status: 503 } }), expectedStatus: 503, expectedType: "infrastructure" },
        { label: "504", makeErr: () => Object.assign(new Error("gateway timeout"), { response: { status: 504 } }), expectedStatus: 503, expectedType: "infrastructure" },
        { label: "ECONNRESET", makeErr: () => Object.assign(new Error("reset"), { code: "ECONNRESET" }), expectedStatus: 503, expectedType: "infrastructure" }
    ];

    for (const c of nonRetryableCases) {
        let attempts = 0;
        const svc = createExecutionService({
            httpClient: {
                async get() { return { data: SAMPLE_LANGUAGES }; },
                async post() { attempts += 1; throw c.makeErr(); }
            },
            sleepFn: async () => {},
            logger: silentLogger
        });

        await assert.rejects(
            () => svc.executeCode({ language: "python", code: "print(1)" }),
            (err) => err instanceof AppError && err.statusCode === c.expectedStatus && err.errorType === c.expectedType,
            `Failed for case ${c.label}`
        );
        assert.equal(attempts, 1, `POST must not retry on ${c.label}`);
    }

    // Connection refused (request definitely never reached Judge0) -> retries once and succeeds
    let refusedAttempts = 0;
    const retryService = createExecutionService({
        httpClient: {
            async get() { return { data: SAMPLE_LANGUAGES }; },
            async post() {
                refusedAttempts += 1;
                if (refusedAttempts === 1) {
                    throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
                }
                return {
                    data: {
                        stdout: "ok",
                        status: { id: 3, description: "Accepted" }
                    }
                };
            }
        },
        sleepFn: async () => {},
        logger: silentLogger
    });

    const ok = await retryService.executeCode({ language: "python", code: "print('ok')" });
    assert.equal(refusedAttempts, 2);
    assert.equal(ok.stdout, "ok");
});

test("executeController returns structured status codes for AppError and hides unexpected errors", async () => {
    const mockRes = () => ({
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    });

    const badReq = createExecuteController({
        async executeInRoom() {
            throw new AppError("Unsupported language: perl", 400, {
                errorType: "validation_error",
                expose: true
            });
        }
    });
    const res1 = mockRes();
    await badReq({ userId: "u1", body: { roomCode: "ROOM1", language: "perl", code: "1" } }, res1);
    assert.equal(res1.statusCode, 400);
    assert.equal(res1.body.errorType, "validation_error");

    const conflictReq = createExecuteController({
        async executeInRoom() {
            const err = new AppError("alice is already running code in this room.", 409, {
                errorType: "execution_in_progress",
                expose: true
            });
            err.activeRun = { runId: "r-1", startedBy: { userId: "u2", username: "alice" } };
            throw err;
        }
    });
    const resConflict = mockRes();
    await conflictReq({ userId: "u1", body: { roomCode: "ROOM1", language: "python", code: "print(1)" } }, resConflict);
    assert.equal(resConflict.statusCode, 409);
    assert.equal(resConflict.body.activeRun.runId, "r-1");

    const boom = createExecuteController({
        async executeInRoom() {
            throw new Error("secret internal stack");
        }
    });
    const res2 = mockRes();
    await boom({ userId: "u1", body: { roomCode: "ROOM1", language: "python", code: "1" } }, res2);
    assert.equal(res2.statusCode, 500);
    assert.equal(res2.body.message, "Execution failed");
});
