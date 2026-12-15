#!/usr/bin/env node
// RuStore Public API client for publishing the Android app.
// Docs: https://www.rustore.ru/help/work-with-rustore-api
//
//   node release/rustore-publish.mjs check
//       Authenticate and list every version (release, alpha, beta) with its status.
//   node release/rustore-publish.mjs next-code [FLOOR]
//       Print a versionCode above every version RuStore knows about and above FLOOR.
//   node release/rustore-publish.mjs upload APK [--submit] [--whats-new TEXT]
//                                          [--publish-type MANUAL|INSTANTLY] [--priority 0-5]
//       Replace the current draft with a new one, upload APK as its main file and,
//       with --submit, send the draft to moderation.
//
// Environment: RUSTORE_KEY_ID, RUSTORE_PRIVATE_KEY (base64 PKCS#8 as issued by
// RuStore Console, or PEM), RUSTORE_PACKAGE (default org.bettermost.mobile).
import {createPrivateKey, sign} from 'node:crypto';
import {openAsBlob} from 'node:fs';
import {basename} from 'node:path';
import {parseArgs} from 'node:util';

// public-api-m.rustore.ru (used in the docs) is signed by the Russian Trusted Root CA, which
// GitHub runners do not trust; public-api.rustore.ru serves the same API with a public CA.
const API = process.env.RUSTORE_API || 'https://public-api.rustore.ru';
const PACKAGE = process.env.RUSTORE_PACKAGE || 'org.bettermost.mobile';
const NO_ACTIVE_VERSION = 3; // exit code of `upload` when RuStore has no published release

function die(msg) {
    console.error(msg);
    process.exit(1);
}

function privateKey() {
    const raw = (process.env.RUSTORE_PRIVATE_KEY || '').trim();
    if (!raw) {
        die('RUSTORE_PRIVATE_KEY is not set');
    }
    if (raw.includes('-----BEGIN')) {
        return createPrivateKey(raw);
    }
    const der = Buffer.from(raw.replace(/\s+/g, ''), 'base64');
    for (const type of ['pkcs8', 'pkcs1']) {
        try {
            return createPrivateKey({key: der, format: 'der', type});
        } catch {
            // try the next encoding
        }
    }
    return die('RUSTORE_PRIVATE_KEY is neither a PEM nor a base64 DER RSA private key');
}

async function call(method, path, {token, json, form} = {}) {
    const headers = {};
    let body;
    if (token) {
        headers['Public-Token'] = token;
    }
    if (json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(json);
    } else if (form) {
        body = form;
    }
    const res = await fetch(API + path, {method, headers, body});
    const text = await res.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        data = null;
    }
    if (!res.ok || !data || data.code !== 'OK') {
        const detail = data?.message || text.slice(0, 500) || res.statusText;
        throw new Error(`${method} ${path}: HTTP ${res.status}: ${detail}`);
    }
    return data;
}

async function auth() {
    const keyId = (process.env.RUSTORE_KEY_ID || '').trim();
    if (!keyId) {
        die('RUSTORE_KEY_ID is not set');
    }
    const timestamp = new Date().toISOString().replace('Z', '+00:00');
    const signature = sign('sha512', Buffer.from(keyId + timestamp), privateKey()).toString('base64');
    const data = await call('POST', '/public/auth/', {json: {keyId, timestamp, signature}});
    return data.body.jwe;
}

async function versions(token) {
    const all = [];
    for (let page = 0; ; page++) {
        const q = new URLSearchParams({filterTestingType: 'ALL', page: String(page), size: '100'});
        const {body} = await call('GET', `/public/v1/application/${PACKAGE}/version?${q}`, {token});
        all.push(...(body?.content || []));
        if (!body || page + 1 >= (body.totalPages || 0)) {
            return all;
        }
    }
}

function nextCode(list, floor) {
    const codes = list.map((v) => Number(v.versionCode)).filter(Number.isFinite);
    return Math.max(floor, ...codes) + 1;
}

async function upload(token, apk, opts) {
    const appPath = `/public/v1/application/${PACKAGE}/version`;

    // RuStore keeps one draft per app and replaces it when a new one is created. Refuse to
    // overwrite an alpha or beta draft; delete a stale release draft explicitly so the log
    // says what was dropped.
    const list = await versions(token);
    if (!list.some((v) => !v.testingType && ['ACTIVE', 'PARTIAL_ACTIVE'].includes(v.versionStatus))) {
        // RuStore answers "Not found active version" to a draft request until a release
        // version has been published once in RuStore Console.
        console.error(`${PACKAGE} has no published release version in RuStore yet; publish the first one in RuStore Console`);
        process.exit(NO_ACTIVE_VERSION);
    }
    const drafts = list.filter((v) => v.versionStatus === 'DRAFT');
    const testing = drafts.find((v) => v.testingType);
    if (testing) {
        throw new Error(`A ${testing.testingType} draft ${testing.versionId} exists in RuStore Console; finish or delete it first`);
    }
    for (const v of drafts) {
        console.log(`Deleting existing draft ${v.versionId} (versionCode ${v.versionCode ?? '-'})`);
        await call('DELETE', `${appPath}/${v.versionId}`, {token});
    }

    const draft = {publishType: opts['publish-type']};
    if (opts['whats-new']) {
        draft.whatsNew = opts['whats-new'].slice(0, 5000);
    }
    const created = await call('POST', appPath, {token, json: draft});
    // The docs show the id both as `body` and as `content.versionId`.
    const raw = created.body ?? created.content;
    const versionId = typeof raw === 'object' && raw !== null ? raw.versionId : raw;
    if (!/^\d+$/.test(String(versionId ?? ''))) {
        throw new Error(`Unexpected create-draft response: ${JSON.stringify(created)}`);
    }
    console.log(`Created draft ${versionId} (publishType ${draft.publishType})`);

    const form = new FormData();
    form.append('file', await openAsBlob(apk), basename(apk));
    const uploaded = await call('POST', `${appPath}/${versionId}/apk?isMainApk=true&servicesType=Unknown`, {token, form});
    console.log(`Uploaded ${basename(apk)}`);
    const perms = uploaded.body?.permissions;
    if (perms && Object.keys(perms).length) {
        console.log(`Sensitive permissions reported by RuStore: ${Object.keys(perms).join(', ')}`);
    }

    if (opts.submit) {
        await call('POST', `${appPath}/${versionId}/commit?priorityUpdate=${opts.priority}`, {token});
        console.log(`Draft ${versionId} sent to moderation`);
    } else {
        console.log(`Draft ${versionId} left in RuStore Console; not sent to moderation`);
    }
    return versionId;
}

async function main() {
    const {positionals, values} = parseArgs({
        allowPositionals: true,
        options: {
            submit: {type: 'boolean', default: false},
            'whats-new': {type: 'string'},
            'publish-type': {type: 'string', default: 'MANUAL'},
            priority: {type: 'string', default: '0'},
        },
    });
    const [cmd, arg] = positionals;
    if (!['MANUAL', 'INSTANTLY'].includes(values['publish-type'])) {
        die('--publish-type must be MANUAL or INSTANTLY');
    }
    if (!/^[0-5]$/.test(values.priority)) {
        die('--priority must be 0-5');
    }

    switch (cmd) {
    case 'check': {
        const list = await versions(await auth());
        console.log(`Authenticated. ${list.length} version(s) of ${PACKAGE}:`);
        for (const v of list) {
            console.log([v.versionId, v.versionName, v.versionCode, v.versionStatus, v.testingType ?? 'release', v.publishType].join('\t'));
        }
        console.log(`Next versionCode: ${nextCode(list, 0)}`);
        break;
    }
    case 'next-code': {
        const floor = Number(arg ?? 0);
        if (!Number.isInteger(floor) || floor < 0) {
            die('FLOOR must be a non-negative integer');
        }
        console.log(nextCode(await versions(await auth()), floor));
        break;
    }
    case 'upload':
        if (!arg) {
            die('Usage: upload APK [--submit]');
        }
        await upload(await auth(), arg, values);
        break;
    default:
        die('Usage: rustore-publish.mjs check | next-code [FLOOR] | upload APK [--submit] [--whats-new TEXT]');
    }
}

main().catch((err) => die(err.message));
