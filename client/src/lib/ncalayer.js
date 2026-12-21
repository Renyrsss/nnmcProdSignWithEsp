// Клиент NCALayer для подписания НЕСКОЛЬКИХ документов за один ввод пароля.
//
// Старый метод commonUtils.createCMSSignatureFromBase64 открывает окно пароля
// на каждый вызов. Метод sign модуля kz.gov.pki.knca.basics принимает массив:
// ключ открывается один раз, затем подписывается весь массив. Для CMS массив
// поддерживается в NCALayer, обновлённом после 11.10.2024; порядок подписей
// в ответе совпадает с порядком документов
// (https://forum.pki.gov.kz/t/5131, https://forum.pki.gov.kz/t/4519).

import { cmsMatchesDocument, normalizeCmsBase64 } from "./cms.js";

export const NCA_LAYER_URL = "wss://127.0.0.1:13579/";

const SIGNING_KEY_USAGE_OID = "1.3.6.1.5.5.7.3.4";

// Все документы порции уходят одним сообщением и целиком лежат в памяти
// NCALayer, поэтому объём ограничен. Одна порция = один ввод пароля.
const DEFAULT_MAX_PORTION_MB = 50;
const configuredMb = Number(import.meta.env?.VITE_NCALAYER_MAX_BATCH_MB);
export const MAX_PORTION_BYTES =
    (configuredMb > 0 ? configuredMb : DEFAULT_MAX_PORTION_MB) * 1024 * 1024;

export class NcaLayerError extends Error {
    constructor(message, { code = "ncalayer_error", canceled = false } = {}) {
        super(message);
        this.name = "NcaLayerError";
        this.code = code;
        this.canceled = canceled;
    }
}

const OUTDATED_MESSAGE =
    "Ваша версия NCALayer не умеет подписывать несколько документов сразу. " +
    "Обновите NCALayer (ncl.pki.gov.kz) и перезапустите его.";

export const bytesToBase64 = (bytes) => {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(""));
};

/** Делит документы на порции по объёму, сохраняя порядок. */
export const splitIntoPortions = (items, maxBytes = MAX_PORTION_BYTES) => {
    const portions = [];
    let current = [];
    let currentSize = 0;
    for (const item of items) {
        const size = item.bytes.length;
        if (current.length > 0 && currentSize + size > maxBytes) {
            portions.push(current);
            current = [];
            currentSize = 0;
        }
        current.push(item);
        currentSize += size;
    }
    if (current.length > 0) portions.push(current);
    return portions;
};

const toFriendlyError = (response) => {
    const raw = [response.message, response.details].filter(Boolean).join(" ");
    const code = String(response.code || response.errorCode || "ncalayer_error");
    if (code === "MODULE_NOT_FOUND") {
        return new NcaLayerError(OUTDATED_MESSAGE, { code });
    }
    if (/password|парол/i.test(raw)) {
        return new NcaLayerError("Неверный пароль от ЭЦП", { code });
    }
    return new NcaLayerError(
        raw ? `Ошибка NCALayer: ${raw}` : "NCALayer не смог подписать документы",
        { code }
    );
};

/**
 * Разбирает ответ NCALayer. Возвращает массив подписей (base64 без PEM-рамки)
 * либо null, если это служебное сообщение.
 */
export const parseSignResponse = (response, expectedCount) => {
    if (response?.result?.version) return null;

    if (response?.errorCode || response?.success === false) {
        throw toFriendlyError(response);
    }
    if (typeof response?.status !== "boolean") return null;
    if (!response.status) throw toFriendlyError(response);

    const result = response.body?.result;
    if (result === undefined || result === null) {
        throw new NcaLayerError("Подписание отменено пользователем", {
            code: "canceled",
            canceled: true,
        });
    }

    const signatures = Array.isArray(result) ? result : [result];
    if (signatures.length !== expectedCount) {
        throw new NcaLayerError(
            !Array.isArray(result)
                ? OUTDATED_MESSAGE
                : `NCALayer вернул подписей: ${signatures.length}, ожидалось: ${expectedCount}. Ни один документ не сохранён.`,
            { code: "signature_count_mismatch" }
        );
    }
    return signatures.map(normalizeCmsBase64);
};

/**
 * Подписывает массив документов одним запросом (один ввод пароля).
 * @param {Uint8Array[]} documents
 * @returns {Promise<string[]>} CMS (base64) в том же порядке
 */
export const signDocuments = (documents, { WebSocketImpl } = {}) =>
    new Promise((resolve, reject) => {
        const Socket = WebSocketImpl || WebSocket;
        const ws = new Socket(NCA_LAYER_URL);
        let settled = false;
        let opened = false;

        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            callback(value);
            ws.close();
        };

        ws.onopen = () => {
            opened = true;
            try {
                ws.send(
                    JSON.stringify({
                        module: "kz.gov.pki.knca.basics",
                        method: "sign",
                        args: {
                            allowedStorages: ["PKCS12"],
                            format: "cms",
                            data: documents.map(bytesToBase64),
                            // Как и прежний метод: документ вложен в CMS,
                            // без метки времени (tsaProfile не указан).
                            signingParams: {
                                decode: true,
                                encapsulate: true,
                                digested: false,
                            },
                            signerParams: {
                                extKeyUsageOids: [SIGNING_KEY_USAGE_OID],
                            },
                            locale: "ru",
                        },
                    })
                );
            } catch (error) {
                finish(reject, error);
            }
        };

        ws.onmessage = (event) => {
            try {
                const signatures = parseSignResponse(
                    JSON.parse(event.data),
                    documents.length
                );
                if (!signatures) return;

                // Подпись не должна попасть к чужому документу.
                signatures.forEach((signature, index) => {
                    if (!cmsMatchesDocument(signature, documents[index])) {
                        throw new NcaLayerError(
                            "Подпись не соответствует документу. Ни один документ не сохранён.",
                            { code: "signature_document_mismatch" }
                        );
                    }
                });
                finish(resolve, signatures);
            } catch (error) {
                finish(
                    reject,
                    error instanceof NcaLayerError
                        ? error
                        : new NcaLayerError(
                              "Не удалось разобрать ответ NCALayer",
                              { code: "bad_response" }
                          )
                );
            }
        };

        ws.onerror = () => {
            finish(
                reject,
                new NcaLayerError(
                    opened
                        ? "Соединение с NCALayer прервано"
                        : "Не удалось подключиться к NCALayer. Проверьте, что он запущен, и разрешите браузеру доступ к локальной сети, если он спрашивает.",
                    { code: "websocket_error" }
                )
            );
        };

        ws.onclose = () => {
            finish(
                reject,
                new NcaLayerError(
                    "NCALayer закрыл соединение до завершения подписания",
                    { code: "websocket_closed" }
                )
            );
        };
    });
