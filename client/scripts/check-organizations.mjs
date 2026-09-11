import assert from "node:assert/strict";
import axios from "axios";
import { createServer } from "vite";

const TEST_ORGANIZATIONS = [
    {
        code: "nnmc",
        name: "NNMC",
        shortName: "NNMC",
        apiBase: "http://127.0.0.1:1345",
        status: "active",
        theme: "indigo",
    },
    {
        code: "mexel",
        name: "Mexel Health",
        shortName: "Mexel",
        apiBase: "http://127.0.0.1:1346",
        status: "active",
        theme: "emerald",
    },
    {
        code: "biocraft",
        name: "BioCraft",
        shortName: "BioCraft",
        apiBase: "http://127.0.0.1:1347",
        status: "active",
        theme: "amber",
    },
];

class MemoryStorage {
    constructor() {
        this.values = new Map();
    }

    getItem(key) {
        return this.values.has(key) ? this.values.get(key) : null;
    }

    setItem(key, value) {
        this.values.set(key, String(value));
    }

    removeItem(key) {
        this.values.delete(key);
    }
}

process.env.VITE_ORGANIZATIONS_JSON = JSON.stringify(TEST_ORGANIZATIONS);
globalThis.localStorage = new MemoryStorage();
globalThis.sessionStorage = new MemoryStorage();
globalThis.window = {
    location: { search: "?organization=biocraft" },
    dispatchEvent() {},
};
globalThis.document = { title: "" };
globalThis.CustomEvent = class CustomEvent {
    constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
    }
};

const originalAxiosGet = axios.get;
const originalAxiosPost = axios.post;
const vite = await createServer({
    root: new URL("..", import.meta.url).pathname,
    mode: "production",
    appType: "custom",
    server: { middlewareMode: true },
});

try {
    const organizationsModule = await vite.ssrLoadModule(
        "/src/config/organizations.js"
    );
    const authModule = await vite.ssrLoadModule("/src/api/auth.js");

    assert.deepEqual(
        organizationsModule.organizations.map(({ code }) => code),
        ["nnmc", "mexel", "biocraft"]
    );
    assert.deepEqual(
        organizationsModule.availableOrganizations.map(({ code }) => code),
        ["nnmc", "mexel", "biocraft"]
    );
    assert.equal(
        organizationsModule.getApiRoot("biocraft"),
        "http://127.0.0.1:1347/api"
    );
    assert.equal(organizationsModule.getActiveOrganizationCode(), "biocraft");

    let postedTo = null;
    axios.get = async (url) => {
        assert.equal(url, "http://127.0.0.1:1347/api/system/organization");
        return { data: { data: { code: "biocraft", shortName: "BioCraft" } } };
    };
    axios.post = async (url) => {
        postedTo = url;
        return { data: {} };
    };

    await authModule.login("integration-user", "not-a-real-password", "biocraft");
    assert.equal(postedTo, "http://127.0.0.1:1347/api/auth/local");

    for (const invalidIdentity of [{ code: "mexel" }, {}]) {
        postedTo = null;
        axios.get = async () => ({ data: { data: invalidIdentity } });

        await assert.rejects(
            authModule.login(
                "integration-user",
                "not-a-real-password",
                "biocraft"
            ),
            /Вход остановлен для защиты документов/
        );
        assert.equal(postedTo, null, "credentials must not be sent");
    }

    console.log("Organization registry and secure login routing: OK");
} finally {
    axios.get = originalAxiosGet;
    axios.post = originalAxiosPost;
    await vite.close();
}
