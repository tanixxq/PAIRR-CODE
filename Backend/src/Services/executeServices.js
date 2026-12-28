import axios from "axios";
import {
    ALLOWED_LANGUAGES,
    DEFAULT_JUDGE0_BASE_URL,
    MAX_CODE_BYTES,
    MAX_STDIN_BYTES
} from "../config/env.js";
import { AppError } from "../utils/AppError.js";

// Matched against Judge0's language `name` field, anchored to the start so
// e.g. "c" never matches "C++" or "C#".
export const LANGUAGE_PATTERNS = {
    javascript: /^javascript/i,
    typescript: /^typescript/i,
    python: /^python \(3/i,
    java: /^java \(/i,
    cpp: /^c\+\+ \(/i,
    c: /^c \(/i,
    go: /^go \(/i
};

const CACHE_TTL_MS = 60 * 60 * 1000;
const LANGUAGE_FETCH_TIMEOUT_MS = 6000;
const SUBMIT_TIMEOUT_MS = 10000;
const EXECUTION_DEADLINE_MS = 18000;
const MAX_LANGUAGE_RETRIES = 1;
const MAX_SUBMIT_RETRIES = 1;
const RETRY_DELAY_MS = 600;

const RETRYABLE_NETWORK_CODES = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN"
]);

// Errors where the TCP request definitely never reached the Judge0 server.
const SAFE_SUBMIT_RETRY_CODES = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN"
]);

const RETRYABLE_STATUS_CODES = new Set([502, 503, 504]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function getJudge0BaseUrl(env = process.env) {
    const raw = env.JUDGE0_BASE_URL;
    if (typeof raw !== "string" || !raw.trim()) {
        return DEFAULT_JUDGE0_BASE_URL;
    }
    return raw.trim().replace(/\/+$/, "");
}

function buildJudge0Headers(env = process.env) {
    const headers = {};
    if (env.JUDGE0_API_KEY?.trim()) {
        headers["X-RapidAPI-Key"] = env.JUDGE0_API_KEY.trim();
    }
    if (env.JUDGE0_API_HOST?.trim()) {
        headers["X-RapidAPI-Host"] = env.JUDGE0_API_HOST.trim();
    }
    return headers;
}

function isTimeoutError(error) {
    return error?.code === "ECONNABORTED" || error?.code === "ETIMEDOUT";
}

function isRetryableLanguageError(error) {
    if (isTimeoutError(error)) return true;
    const status = error?.response?.status;
    if (status) return RETRYABLE_STATUS_CODES.has(status);
    return !error?.response && RETRYABLE_NETWORK_CODES.has(error?.code);
}

// Non-idempotent submission POST: NEVER retry on timeouts, ECONNRESET, HTTP
// 5xx (502/503/504), or 4xx/429 because the provider may have already accepted
// and begun executing the submission. Only retry when the connection was
// definitely never established.
function isRetryableSubmitError(error) {
    if (isTimeoutError(error) || error?.response) return false;
    return SAFE_SUBMIT_RETRY_CODES.has(error?.code);
}

export function classifyJudge0Status(status) {
    const statusId = status?.id ?? null;
    const description = status?.description || "Unknown status";

    if (statusId === 3) {
        return { exitCode: 0, errorType: "none", status: description, statusId };
    }
    if (statusId === 5) {
        return { exitCode: 1, errorType: "timeout", status: description, statusId };
    }
    if (statusId === 6) {
        return { exitCode: 1, errorType: "compile_error", status: description, statusId };
    }
    if (statusId !== null && statusId >= 7 && statusId <= 12) {
        return { exitCode: 1, errorType: "runtime_error", status: description, statusId };
    }
    if (statusId === 13 || statusId === 14) {
        return { exitCode: 1, errorType: "internal_error", status: description, statusId };
    }
    if (/memory/i.test(description)) {
        return { exitCode: 1, errorType: "memory_limit", status: description, statusId };
    }

    return { exitCode: 1, errorType: "runtime_error", status: description, statusId };
}

export function validateExecutionInput({ language, code, input = "" }) {
    if (typeof language !== "string" || !ALLOWED_LANGUAGES.has(language)) {
        throw new AppError(`Unsupported language: ${String(language)}`, 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    if (typeof code !== "string") {
        throw new AppError("Code must be a string", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    if (!code.trim()) {
        throw new AppError("Write some code first.", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
        throw new AppError(
            `Code exceeds maximum allowed size (${MAX_CODE_BYTES / 1024} KB).`,
            413,
            { errorType: "validation_error", expose: true }
        );
    }

    if (typeof input !== "string") {
        throw new AppError("Input (stdin) must be a string", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    if (Buffer.byteLength(input, "utf8") > MAX_STDIN_BYTES) {
        throw new AppError(
            `Input exceeds maximum allowed size (${MAX_STDIN_BYTES / 1024} KB).`,
            413,
            { errorType: "validation_error", expose: true }
        );
    }

    return { language, code, input };
}

function mapProviderError(error, logger) {
    if (error instanceof AppError) {
        return error;
    }

    const status = error?.response?.status;
    logger?.error?.(
        "JUDGE0 REQUEST FAILED —",
        "status:", status,
        "code:", error?.code,
        "message:", error?.message
    );

    if (status === 429) {
        return new AppError(
            "Execution rate limit reached on the runner service. Please wait a moment and try again.",
            429,
            { errorType: "rate_limit", expose: true }
        );
    }

    if (isTimeoutError(error)) {
        return new AppError(
            "Execution service timed out before finishing. Try again or check for an infinite loop.",
            504,
            { errorType: "infrastructure_timeout", expose: true }
        );
    }

    return new AppError(
        "Execution service is temporarily unavailable. Please try running again.",
        503,
        { errorType: "infrastructure", expose: true }
    );
}

export function createExecutionService({
    httpClient = axios,
    env = process.env,
    now = () => Date.now(),
    sleepFn = sleep,
    deadlineMs = EXECUTION_DEADLINE_MS,
    submitTimeoutMs = SUBMIT_TIMEOUT_MS,
    languageFetchTimeoutMs = LANGUAGE_FETCH_TIMEOUT_MS,
    logger = console
} = {}) {
    let languageListCache = null;
    let cacheFetchedAt = 0;
    let languageListInFlight = null;

    async function fetchLanguageList(remainingMs) {
        const baseUrl = getJudge0BaseUrl(env);
        const headers = buildJudge0Headers(env);

        let lastError;
        for (let attempt = 0; attempt <= MAX_LANGUAGE_RETRIES; attempt++) {
            const timeout = Math.min(languageFetchTimeoutMs, remainingMs());
            if (timeout <= 0) {
                throw new AppError(
                    "Execution service timed out while loading supported languages.",
                    504,
                    { errorType: "infrastructure_timeout", expose: true }
                );
            }

            try {
                const res = await httpClient.get(`${baseUrl}/languages`, {
                    timeout,
                    headers
                });

                if (!Array.isArray(res?.data) || res.data.length === 0) {
                    throw new Error("Invalid language list returned by execution service");
                }

                languageListCache = res.data;
                cacheFetchedAt = now();
                return languageListCache;
            } catch (error) {
                lastError = error;
                if (attempt >= MAX_LANGUAGE_RETRIES || !isRetryableLanguageError(error)) {
                    break;
                }
                if (remainingMs() <= RETRY_DELAY_MS) {
                    break;
                }
                await sleepFn(RETRY_DELAY_MS);
            }
        }

        throw mapProviderError(lastError, logger);
    }

    async function getLanguageIdFor(language, remainingMs) {
        const pattern = LANGUAGE_PATTERNS[language];
        if (!pattern) return null;

        if (!languageListCache || now() - cacheFetchedAt > CACHE_TTL_MS) {
            if (!languageListInFlight) {
                languageListInFlight = fetchLanguageList(remainingMs).finally(() => {
                    languageListInFlight = null;
                });
            }
            await languageListInFlight;
        }

        const candidates = languageListCache.filter(
            (l) => l && typeof l.name === "string" && pattern.test(l.name)
        );
        if (candidates.length === 0) return null;

        const stable = candidates.find(
            (l) => !/nightly|insider|head|beta/i.test(l.name)
        );

        return (stable || candidates[0]).id;
    }

    async function executeCode(rawInput) {
        const { language, code, input } = validateExecutionInput(rawInput || {});
        const deadlineAt = now() + deadlineMs;
        const remainingMs = () => deadlineAt - now();

        const languageId = await getLanguageIdFor(language, remainingMs);
        if (!languageId) {
            throw new AppError(
                `Language "${language}" is currently unavailable on the execution service.`,
                503,
                { errorType: "infrastructure", expose: true }
            );
        }

        const baseUrl = getJudge0BaseUrl(env);
        const submitUrl = `${baseUrl}/submissions?wait=true&base64_encoded=false`;
        const headers = buildJudge0Headers(env);

        let lastError;
        for (let attempt = 0; attempt <= MAX_SUBMIT_RETRIES; attempt++) {
            const timeout = Math.min(submitTimeoutMs, remainingMs());
            if (timeout <= 0) {
                throw new AppError(
                    "Execution service timed out before submitting code.",
                    504,
                    { errorType: "infrastructure_timeout", expose: true }
                );
            }

            try {
                const response = await httpClient.post(
                    submitUrl,
                    {
                        source_code: code,
                        language_id: languageId,
                        stdin: input
                    },
                    {
                        timeout,
                        headers
                    }
                );

                const data = response?.data || {};
                const {
                    stdout,
                    stderr,
                    compile_output: compileOutput,
                    message,
                    status,
                    time,
                    memory
                } = data;

                const classified = classifyJudge0Status(status);
                const combinedStderr =
                    stderr || compileOutput || message || "";

                return {
                    stdout: typeof stdout === "string" ? stdout : "",
                    stderr: typeof combinedStderr === "string" ? combinedStderr : "",
                    compileOutput: typeof compileOutput === "string" ? compileOutput : "",
                    runtimeError: typeof stderr === "string" ? stderr : "",
                    message: typeof message === "string" ? message : "",
                    status: classified.status,
                    statusId: classified.statusId,
                    errorType: classified.errorType,
                    exitCode: classified.exitCode,
                    time: time ?? null,
                    memory: memory ?? null
                };
            } catch (error) {
                lastError = error;
                if (attempt >= MAX_SUBMIT_RETRIES || !isRetryableSubmitError(error)) {
                    break;
                }
                if (remainingMs() <= RETRY_DELAY_MS) {
                    break;
                }
                await sleepFn(RETRY_DELAY_MS);
            }
        }

        throw mapProviderError(lastError, logger);
    }

    return {
        executeCode,
        _clearCache() {
            languageListCache = null;
            cacheFetchedAt = 0;
            languageListInFlight = null;
        }
    };
}

const defaultExecutionService = createExecutionService();

export const executeCode = (payload) => defaultExecutionService.executeCode(payload);
