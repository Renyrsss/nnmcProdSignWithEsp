import React, { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
    getActionablePendingDocuments,
    getDocumentFileUrl,
    getSigningSettings,
    reportDocumentSignatureError,
    updateDocument,
    uploadFile,
} from "../api/documents";
import { getCurrentUser } from "../api/auth";
import {
    Shield,
    FileText,
    CheckCircle,
    Loader2,
    ArrowLeft,
    XCircle,
    Play,
    RefreshCw,
} from "lucide-react";
import { useToast } from "./Toast";
import { forEachWithLimit } from "../lib/async";
import { signInPortions } from "../lib/batchSigning";
import { splitIntoPortions } from "../lib/ncalayer";
import { createStampedPdf, loadStampFonts } from "../lib/signatureStamp";
import { resolveStampTemplates } from "../lib/stampTemplate";

const DOWNLOAD_CONCURRENCY = 4;
const SAVE_CONCURRENCY = 3;

const isPdf = (bytes) =>
    String.fromCharCode(...bytes.slice(0, 4)) === "%PDF";

const downloadPdf = async (doc) => {
    const url = await getDocumentFileUrl(doc.documentId);
    const response = await fetch(url);
    if (!response.ok) throw new Error("Не удалось загрузить файл");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!isPdf(bytes)) throw new Error("Файл не является PDF");
    return bytes;
};

const toSaveErrorText = (error) =>
    !error?.message || error.message === "Network Error"
        ? "Нет связи с сервером, документ не сохранён"
        : error.message;

const canRedownload = (item) =>
    item.state === "failed" && !item.signature && !item.isStale;

/**
 * Состояния документа в пачке:
 *   loading  — скачивается
 *   ready    — ждёт подписи
 *   signed   — подпись получена, но ещё не сохранена на сервере
 *   saving   — сохраняется
 *   done     — сохранён
 *   failed   — не удалось; item.signature есть => можно повторить без пароля
 */
export default function BatchSignPage() {
    const location = useLocation();
    const navigate = useNavigate();
    const toast = useToast();

    // Файлы и подписи держим в ref: это сотни мегабайт, рендеру они не нужны.
    const itemsRef = useRef([]);
    const [rows, setRows] = useState([]);
    const [phase, setPhase] = useState("loading");
    const [statusMessage, setStatusMessage] = useState("");
    const [errorMessage, setErrorMessage] = useState("");
    const [certInfo, setCertInfo] = useState(null);
    const startedRef = useRef(false);

    const syncRows = useCallback(() => {
        setRows(
            itemsRef.current.map((item) => ({
                id: item.doc.id,
                title: item.doc.title,
                state: item.state,
                error: item.error,
                size: item.bytes?.length || 0,
                hasSignature: Boolean(item.signature),
                canRedownload: canRedownload(item),
            }))
        );
    }, []);

    const setItem = useCallback(
        (item, patch) => {
            Object.assign(item, patch);
            syncRows();
        },
        [syncRows]
    );

    const downloadItems = useCallback(
        (items) =>
            forEachWithLimit(items, DOWNLOAD_CONCURRENCY, async (item) => {
                setItem(item, { state: "loading", error: null });
                try {
                    const bytes = await downloadPdf(item.doc);
                    setItem(item, { bytes, state: "ready" });
                } catch (error) {
                    console.error(`Документ ${item.doc.id}:`, error);
                    setItem(item, {
                        state: "failed",
                        error: error?.message || "Не удалось загрузить файл",
                    });
                }
            }),
        [setItem]
    );

    useEffect(() => {
        if (startedRef.current) return;
        startedRef.current = true;

        const load = async () => {
            const documentIds = new Set(location.state?.documentIds || []);
            if (documentIds.size === 0) {
                toast.error("Не выбраны документы для подписания");
                navigate("/documents/pending");
                return;
            }
            try {
                // Только те, где сейчас моя очередь: после обновления страницы
                // уже подписанные документы не попадут в пачку повторно.
                const actionable = await getActionablePendingDocuments();
                const selected = actionable.filter(
                    (doc) =>
                        documentIds.has(doc.id) && doc.signatureType === "eds"
                );
                if (selected.length === 0) {
                    toast.info("Выбранные документы уже подписаны или недоступны");
                    navigate("/documents/pending");
                    return;
                }
                if (selected.length < documentIds.size) {
                    toast.warning(
                        `Доступно для подписи: ${selected.length} из ${documentIds.size}`
                    );
                }
                itemsRef.current = selected.map((doc) => ({
                    doc,
                    state: "loading",
                    error: null,
                }));
                syncRows();
                await Promise.all([
                    loadStampFonts(),
                    downloadItems(itemsRef.current),
                ]);
                setPhase("idle");
            } catch (error) {
                console.error("Ошибка загрузки документов:", error);
                toast.error("Ошибка загрузки документов");
                navigate("/documents/pending");
            }
        };
        load();
        // Загрузка выполняется один раз при открытии страницы.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const isBusy = phase === "signing" || phase === "saving";

    // Закрытие вкладки посреди сохранения потеряет полученные подписи.
    useEffect(() => {
        if (!isBusy) return;
        const warn = (event) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [isBusy]);

    const saveItem = async (item, fonts, settings) => {
        const { doc, signature } = item;
        const user = getCurrentUser();
        const role = signature.certData.name || "Подписант";
        const signedAt = signature.certData.timestamp;

        // Результаты загрузок запоминаем: повтор не создаст дубли файлов.
        if (!item.uploadedPdf) {
            const stamped = await createStampedPdf({
                originalBytes: item.bytes,
                certData: signature.certData,
                signatureIndex: doc.signatureHistory?.length || 0,
                userDisplayName: user.fullName || user.username || "",
                fonts,
                stamp: {
                    title: doc.title,
                    uid: doc.uid,
                    ...resolveStampTemplates(settings, doc.documentType),
                },
            });
            item.uploadedPdf = await uploadFile(
                new Blob([stamped], { type: "application/pdf" })
            );
        }
        if (!item.uploadedCms) {
            const fileName = `${doc.title}_${user.username}_${Date.now()}.cms`;
            const uploaded = await uploadFile(
                new File([signature.cmsBlob], fileName, {
                    type: "application/pkcs7-signature",
                })
            );
            item.uploadedCms = {
                url: uploaded?.url || null,
                name: uploaded?.name || fileName,
            };
        }

        const signers = doc.signers.map((signer) =>
            Number(signer.userId) === Number(user.id)
                ? { ...signer, status: "signed", role, signedAt }
                : signer
        );
        const signatureHistory = [
            ...(doc.signatureHistory || []),
            {
                userId: user.id,
                userName: user.fullName || user.username,
                role,
                signedAt,
                signatureType: "eds",
                cmsFileUrl: item.uploadedCms.url,
                cmsFileName: item.uploadedCms.name,
                iin: signature.certData.iin || null,
            },
        ];

        await updateDocument(
            doc.documentId,
            {
                currentFile: item.uploadedPdf.id,
                signers,
                signatureHistory,
                status: signers.every((signer) => signer.status === "signed")
                    ? "completed"
                    : "in_progress",
            },
            { expectedCurrentFileId: doc.currentFile?.id }
        );
    };

    const saveSignedItems = async () => {
        const toSave = itemsRef.current.filter(
            (item) => item.signature && item.state !== "done"
        );
        if (toSave.length === 0) return;

        setPhase("saving");
        setStatusMessage("Пароль больше не нужен. Сохраняем документы...");
        const [fonts, settings] = await Promise.all([
            loadStampFonts(),
            getSigningSettings(),
        ]);

        await forEachWithLimit(toSave, SAVE_CONCURRENCY, async (item) => {
            setItem(item, { state: "saving", error: null });
            try {
                await saveItem(item, fonts, settings);
                // Освобождаем память: файл и подпись уже на сервере.
                setItem(item, { state: "done", bytes: null, signature: null });
            } catch (error) {
                console.error(`Документ ${item.doc.id}:`, error);
                setItem(item, {
                    state: "failed",
                    error: toSaveErrorText(error),
                    // Подпись устаревшей версии бесполезна.
                    ...(error?.status === 409
                        ? { signature: null, bytes: null, isStale: true }
                        : {}),
                });
            }
        });
    };

    const finishRun = () => {
        const items = itemsRef.current;
        const done = items.filter((item) => item.state === "done").length;
        setStatusMessage("");
        if (done === items.length) {
            setPhase("complete");
            toast.success(`Подписано документов: ${done}`);
        } else {
            setPhase("idle");
            if (done > 0) {
                toast.warning(`Подписано ${done} из ${items.length} документов`);
            }
        }
    };

    const startSigning = async () => {
        setErrorMessage("");
        setPhase("signing");

        const toSign = itemsRef.current.filter((item) => item.state === "ready");
        try {
            await signInPortions(toSign, {
                onPortion: (number, total, count) =>
                    setStatusMessage(
                        total === 1
                            ? `Выберите ключ ЭЦП и введите пароль один раз (документов: ${count})`
                            : `Часть ${number} из ${total}: введите пароль в окне NCALayer (документов: ${count})`
                    ),
                onSigned: (item, signature) => {
                    setItem(item, { signature, state: "signed" });
                    setCertInfo(signature.certData);
                },
            });
        } catch (error) {
            console.error("Ошибка подписания:", error);
            setErrorMessage(error?.message || "Не удалось подписать документы");
            if (!error?.canceled && toSign[0]) {
                // Для админского мониторинга достаточно одной записи на пачку.
                reportDocumentSignatureError(toSign[0].doc.documentId, {
                    message: `Массовое подписание (${toSign.length}): ${error?.message}`,
                    code: error?.code || "client_error",
                    source: "batch-sign",
                }).catch(() => {});
            }
        }

        // Сохраняем всё, что успели подписать, даже если следующая часть отменена.
        try {
            await saveSignedItems();
        } catch (error) {
            console.error("Ошибка сохранения:", error);
            setErrorMessage(error?.message || "Не удалось сохранить документы");
        }
        finishRun();
    };

    const retrySaving = async () => {
        setErrorMessage("");
        try {
            await saveSignedItems();
        } catch (error) {
            setErrorMessage(error?.message || "Не удалось сохранить документы");
        }
        finishRun();
    };

    const retryDownloads = async () => {
        setPhase("loading");
        await downloadItems(itemsRef.current.filter(canRedownload));
        setPhase("idle");
    };

    const doneCount = rows.filter((row) => row.state === "done").length;
    const readyRows = rows.filter((row) => row.state === "ready");
    const loadedCount = rows.filter((row) => row.state !== "loading").length;
    const retrySaveCount = rows.filter((row) => row.hasSignature).length;
    const redownloadCount = rows.filter((row) => row.canRedownload).length;
    const portionsCount = splitIntoPortions(
        readyRows.map((row) => ({ bytes: { length: row.size } }))
    ).length;

    if (phase === "complete") {
        return (
            <div className='min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 flex items-center justify-center p-4'>
                <div className='bg-white rounded-2xl shadow-xl p-8 max-w-md w-full text-center'>
                    <div className='w-20 h-20 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-6'>
                        <CheckCircle className='w-10 h-10 text-green-600' />
                    </div>
                    <h1 className='text-2xl font-bold text-gray-800 mb-2'>
                        Все документы подписаны!
                    </h1>
                    <p className='text-gray-600 mb-6'>
                        Подписано документов: {doneCount}
                    </p>
                    <SignerInfo certInfo={certInfo} />
                    <div className='mb-6 max-h-60 overflow-y-auto space-y-2'>
                        {rows.map((row) => (
                            <DocumentRow key={row.id} row={row} />
                        ))}
                    </div>
                    <button
                        onClick={() => navigate("/documents/pending")}
                        className='w-full py-3 px-6 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg transition-colors'>
                        Вернуться к документам
                    </button>
                </div>
            </div>
        );
    }

    const progress = phase === "loading" ? loadedCount : doneCount;

    return (
        <div className='min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-4 md:p-8'>
            <div className='max-w-4xl mx-auto'>
                <button
                    onClick={() => navigate("/documents/pending")}
                    disabled={isBusy}
                    className='mb-4 flex items-center gap-2 text-indigo-600 hover:text-indigo-700 disabled:text-gray-400 disabled:cursor-not-allowed'>
                    <ArrowLeft className='w-5 h-5' />
                    Назад к документам
                </button>

                <div className='bg-white rounded-2xl shadow-xl p-4 md:p-8'>
                    <div className='flex items-center gap-3 mb-6'>
                        <Shield className='w-10 h-10 text-indigo-600' />
                        <div>
                            <h1 className='text-2xl font-bold text-gray-800'>
                                Массовое подписание через ЭЦП
                            </h1>
                            <p className='text-gray-600'>
                                Документов в пачке: {rows.length}
                            </p>
                        </div>
                    </div>

                    <SignerInfo certInfo={certInfo} />

                    {phase !== "idle" && (
                        <div className='mb-6' role='status'>
                            <div className='flex items-center justify-between gap-4 mb-2 text-sm'>
                                <span className='flex items-center gap-2 font-medium text-gray-700'>
                                    <Loader2 className='w-4 h-4 text-indigo-600 animate-spin flex-shrink-0' />
                                    {phase === "loading"
                                        ? "Загрузка документов..."
                                        : statusMessage}
                                </span>
                                <span className='text-gray-600 whitespace-nowrap'>
                                    {progress} / {rows.length}
                                </span>
                            </div>
                            <div className='w-full h-3 bg-gray-200 rounded-full overflow-hidden'>
                                <div
                                    className='h-full bg-indigo-600 transition-all duration-300'
                                    style={{
                                        width: `${
                                            rows.length
                                                ? (progress / rows.length) * 100
                                                : 0
                                        }%`,
                                    }}
                                />
                            </div>
                            {isBusy && (
                                <p className='mt-2 text-xs text-gray-500'>
                                    Не закрывайте вкладку до завершения.
                                </p>
                            )}
                        </div>
                    )}

                    {errorMessage && (
                        <div
                            role='alert'
                            className='mb-6 p-4 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2 text-red-800'>
                            <XCircle className='w-5 h-5 flex-shrink-0 mt-0.5' />
                            <span className='font-medium'>{errorMessage}</span>
                        </div>
                    )}

                    <div className='mb-6 max-h-96 overflow-y-auto space-y-2'>
                        {rows.map((row) => (
                            <DocumentRow key={row.id} row={row} />
                        ))}
                    </div>

                    {phase === "idle" && (
                        <div className='space-y-3'>
                            {retrySaveCount > 0 && (
                                <button
                                    onClick={retrySaving}
                                    className='w-full py-3 px-6 bg-green-600 hover:bg-green-700 text-white rounded-xl font-semibold flex items-center justify-center gap-2'>
                                    <RefreshCw className='w-5 h-5' />
                                    Повторить сохранение без пароля (
                                    {retrySaveCount})
                                </button>
                            )}
                            {readyRows.length > 0 && (
                                <>
                                    <div className='p-4 bg-blue-50 border border-blue-200 rounded-xl text-sm text-blue-800'>
                                        {portionsCount === 1
                                            ? `Пароль от ЭЦП нужно ввести один раз: им подпишутся все документы (${readyRows.length}).`
                                            : `Общий объём файлов большой, поэтому документы разбиты на части. Пароль потребуется ввести ${portionsCount} раз(а) вместо ${readyRows.length}.`}{" "}
                                        NCALayer должен быть запущен.
                                    </div>
                                    <button
                                        onClick={startSigning}
                                        className='w-full py-4 px-6 rounded-xl font-semibold flex items-center justify-center gap-3 text-lg transition-colors bg-indigo-600 hover:bg-indigo-700 text-white'>
                                        <Play className='w-6 h-6' />
                                        Подписать документы ({readyRows.length})
                                    </button>
                                </>
                            )}
                            {redownloadCount > 0 && (
                                <button
                                    onClick={retryDownloads}
                                    className='w-full py-3 px-6 bg-gray-200 hover:bg-gray-300 text-gray-700 rounded-xl font-semibold flex items-center justify-center gap-2'>
                                    <RefreshCw className='w-5 h-5' />
                                    Загрузить файлы повторно ({redownloadCount})
                                </button>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

function SignerInfo({ certInfo }) {
    if (!certInfo?.name && !certInfo?.iin) return null;
    return (
        <div className='mb-6 p-3 bg-green-50 border border-green-200 rounded-lg text-sm text-green-800 text-left'>
            <strong>Подписант:</strong> {certInfo.name}
            {certInfo.iin && (
                <span className='ml-3'>
                    <strong>ИИН:</strong> {certInfo.iin}
                </span>
            )}
        </div>
    );
}

const ROW_VIEWS = {
    loading: { label: "Загрузка", className: "bg-gray-50 text-gray-600", icon: Loader2, spin: true },
    ready: { label: "", className: "bg-gray-50 text-gray-700", icon: FileText },
    signed: { label: "Подписан, ждёт сохранения", className: "bg-indigo-50 text-indigo-800", icon: Shield },
    saving: { label: "Сохранение", className: "bg-indigo-50 text-indigo-800", icon: Loader2, spin: true },
    done: { label: "Подписан", className: "bg-green-50 text-green-800", icon: CheckCircle },
    failed: { label: "Ошибка", className: "bg-red-50 text-red-800", icon: XCircle },
};

function DocumentRow({ row }) {
    const view = ROW_VIEWS[row.state];
    const Icon = view.icon;
    return (
        <div
            className={`flex items-center gap-3 p-3 rounded-lg text-sm text-left ${view.className}`}>
            <Icon
                className={`w-5 h-5 flex-shrink-0 ${
                    view.spin ? "animate-spin" : ""
                }`}
            />
            <div className='min-w-0 flex-1'>
                <p className='truncate font-medium'>{row.title}</p>
                {row.error && <p className='text-xs mt-0.5'>{row.error}</p>}
            </div>
            <span className='text-xs whitespace-nowrap'>{view.label}</span>
        </div>
    );
}
