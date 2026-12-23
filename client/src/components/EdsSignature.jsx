import React, { useState, useCallback, useRef } from "react";
import { Shield, CheckCircle, Download, Loader2 } from "lucide-react";
import { getCurrentUser } from "../api/auth";
import { getSigningSettings } from "../api/documents";
import { cmsToBlob, parseCertFromSignature } from "../lib/cms";
import { NCA_LAYER_URL, bytesToBase64 } from "../lib/ncalayer";
import { createStampedPdf, loadStampFonts } from "../lib/signatureStamp";
import { resolveStampTemplates } from "../lib/stampTemplate";

// Получаем ФИО из localStorage
const getUserFullName = () => {
    const user = getCurrentUser();
    return user?.fullName || user?.username || "";
};

export default function EdsSignature({
    file,
    fileUrl,
    onSignatureComplete,
    onSignatureError,
    isCreatingDocument = false,
    isSigningDocument = false,
    signatureIndex = 0,
    userFullName = null,
    // Что вписать в штамп: { title, uid, documentType }
    stampSource = null,
}) {
    const [status, setStatus] = useState("idle");
    const [message, setMessage] = useState("");
    const [, setSignedData] = useState(null);
    const [signedPdfBytes, setSignedPdfBytes] = useState(null);
    const [certInfo, setCertInfo] = useState(null);
    const [cmsBlob, setCmsBlob] = useState(null);
    const [pdfData, setPdfData] = useState(null);
    const [fonts, setFonts] = useState(null);
    const [settings, setSettings] = useState(null);
    const fontsLoaded = Boolean(fonts && settings);
    const wsRef = useRef(null);

    const displayFullName = userFullName || getUserFullName();

    const resetSigningState = useCallback(() => {
        if (
            wsRef.current &&
            wsRef.current.readyState === WebSocket.OPEN
        ) {
            wsRef.current.close();
            wsRef.current = null;
        }
        setStatus("idle");
        setMessage("");
        setSignedData(null);
        setSignedPdfBytes(null);
        setCertInfo(null);
        setCmsBlob(null);
        setPdfData(null);
    }, []);

    // Шрифты и шаблоны штампа загружаем при открытии
    React.useEffect(() => {
        Promise.all([loadStampFonts(), getSigningSettings()])
            .then(([loadedFonts, loadedSettings]) => {
                setFonts(loadedFonts);
                setSettings(loadedSettings);
            })
            .catch((error) => {
                console.error("Ошибка подготовки штампа:", error);
                setStatus("error");
                setMessage(
                    "Не удалось подготовить штамп подписи. Обновите страницу."
                );
            });
    }, []);

    React.useEffect(() => {
        return () => {
            if (wsRef.current) {
                wsRef.current.close();
                wsRef.current = null;
            }
        };
    }, []);

    const loadFile = async (uploadedFile) => {
        try {
            const arrayBuffer = await uploadedFile.arrayBuffer();
            setPdfData({
                arrayBuffer,
                base64: bytesToBase64(new Uint8Array(arrayBuffer)),
                name: uploadedFile.name,
            });
        } catch (error) {
            console.error("Ошибка загрузки файла:", error);
            setMessage("Ошибка загрузки файла");
        }
    };

    const loadFileFromUrl = async (url) => {
        try {
            const response = await fetch(url);
            const blob = await response.blob();
            const arrayBuffer = await blob.arrayBuffer();
            setPdfData({
                arrayBuffer,
                base64: bytesToBase64(new Uint8Array(arrayBuffer)),
                name: "document.pdf",
            });
        } catch (error) {
            console.error("Ошибка загрузки файла:", error);
            setMessage("Ошибка загрузки файла");
        }
    };

    React.useEffect(() => {
        resetSigningState();

        if (file) {
            loadFile(file);
        } else if (fileUrl) {
            loadFileFromUrl(fileUrl);
        }
    }, [file, fileUrl, resetSigningState]);

    const signDocument = useCallback(async () => {
        if (!pdfData) {
            setMessage("Файл не загружен");
            return;
        }

        if (!fontsLoaded) {
            setMessage("Штамп ещё готовится, подождите...");
            return;
        }

        setStatus("signing");
        setMessage("Подключение к NCALayer...");

        try {
            const sendSignRequest = (ws) => {
                setMessage("Выберите сертификат в окне NCALayer...");
                const request = {
                    module: "kz.gov.pki.knca.commonUtils",
                    method: "createCMSSignatureFromBase64",
                    args: ["PKCS12", "SIGNATURE", pdfData.base64, true],
                };
                ws.send(JSON.stringify(request));
            };

            const bindHandlers = (ws) => {
                ws.onmessage = async (event) => {
                    try {
                        const response = JSON.parse(event.data);

                        if (response.result?.version) return;

                        const signature =
                            response.responseObject || response.result;
                        const hasSignature =
                            signature &&
                            typeof signature === "string" &&
                            signature.length > 500;

                        if (response.code === "200" && hasSignature) {
                            setSignedData(signature);

                            const parsed = parseCertFromSignature(signature);

                            const certData = {
                                name: parsed.name || "ЭЦП",
                                iin: parsed.iin || "",
                                date: new Date().toLocaleString("ru-RU"),
                                timestamp: new Date().toISOString(),
                            };

                            setCertInfo(certData);
                            setCmsBlob(cmsToBlob(signature));

                            try {
                                setMessage("Создание PDF с QR-кодом...");
                                const pdfWithQR = await createStampedPdf({
                                    originalBytes: pdfData.arrayBuffer,
                                    certData: {
                                        ...certData,
                                        name: parsed.name,
                                    },
                                    signatureIndex,
                                    userDisplayName: displayFullName,
                                    fonts,
                                    stamp: {
                                        title: stampSource?.title,
                                        uid: stampSource?.uid,
                                        ...resolveStampTemplates(
                                            settings,
                                            stampSource?.documentType
                                        ),
                                    },
                                });
                                setSignedPdfBytes(pdfWithQR);
                                setStatus("signed");
                                setMessage(
                                    pdfWithQR === pdfData.arrayBuffer
                                        ? "Документ подписан. Файл защищён от изменений, поэтому штамп на него не поставлен."
                                        : "Документ успешно подписан!"
                                );
                            } catch (e) {
                                console.error("Ошибка PDF", e);
                                setStatus("error");
                                setMessage(
                                    "Не удалось поставить штамп: файл PDF повреждён. Загрузите исправный файл."
                                );
                            }
                        } else if (response.code === "500") {
                            setStatus("error");
                            setMessage("Ошибка: " + response.message);
                            onSignatureError?.({
                                message: response.message || "Ошибка NCALayer",
                                code: response.code,
                                source: "ncalayer",
                            });
                            if (wsRef.current) {
                                wsRef.current.close();
                                wsRef.current = null;
                            }
                        }
                    } catch (e) {
                        console.error("Ошибка", e);
                    }
                };

                ws.onerror = () => {
                    const errorMessage =
                        "Не удалось подключиться к NCALayer. Убедитесь, что NCALayer запущен.";
                    setStatus("error");
                    setMessage(errorMessage);
                    onSignatureError?.({
                        message: errorMessage,
                        code: "websocket_error",
                        source: "ncalayer",
                    });
                    wsRef.current = null;
                };

                ws.onclose = () => {
                    wsRef.current = null;
                };
            };

            const existingWs = wsRef.current;
            if (existingWs && existingWs.readyState === WebSocket.OPEN) {
                bindHandlers(existingWs);
                sendSignRequest(existingWs);
                return;
            }

            const ws = new WebSocket(NCA_LAYER_URL);
            wsRef.current = ws;
            bindHandlers(ws);

            ws.onopen = () => {
                sendSignRequest(ws);
            };
        } catch (error) {
            setStatus("error");
            setMessage(error.message);
            onSignatureError?.({
                message: error.message || "Ошибка подписания",
                code: "client_error",
                source: "eds-signature",
            });
        }
    }, [
        pdfData,
        signatureIndex,
        displayFullName,
        fontsLoaded,
        fonts,
        settings,
        stampSource,
        onSignatureError,
    ]);

    const handleComplete = useCallback(async () => {
        if (!signedPdfBytes || !cmsBlob) return;

        const signedPdfBlob = new Blob([signedPdfBytes], {
            type: "application/pdf",
        });

        if (onSignatureComplete) {
            onSignatureComplete(signedPdfBlob, cmsBlob, {
                type: "eds",
                name: certInfo?.name || "",
                fullName: displayFullName,
                iin: certInfo?.iin || "",
                date: certInfo?.date || new Date().toLocaleString("ru-RU"),
                timestamp: certInfo?.timestamp || new Date().toISOString(),
            });
        }
    }, [
        signedPdfBytes,
        cmsBlob,
        onSignatureComplete,
        certInfo,
        displayFullName,
    ]);

    const downloadPdf = () => {
        if (!signedPdfBytes) return;
        const blob = new Blob([signedPdfBytes], { type: "application/pdf" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `подписанный_${pdfData?.name || "документ.pdf"}`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const downloadCms = () => {
        if (!cmsBlob) return;
        const url = URL.createObjectURL(cmsBlob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${
            pdfData?.name?.replace(".pdf", "") || "документ"
        }_подпись.cms`;
        a.click();
        URL.revokeObjectURL(url);
    };

    return (
        <div className='bg-indigo-50 rounded-xl p-6'>
            <div className='flex items-center gap-3 mb-6'>
                <Shield className='w-8 h-8 text-indigo-600' />
                <div>
                    <h2 className='text-xl font-semibold text-gray-800'>
                        Подписание через ЭЦП
                    </h2>
                    <p className='text-sm text-gray-600'>
                        Электронная цифровая подпись NCALayer
                    </p>
                </div>
            </div>

            {/* Показываем кто подписывает */}
            {displayFullName && (
                <div className='mb-4 p-3 bg-white rounded-lg border border-gray-200'>
                    <p className='text-sm text-gray-600'>Подписант:</p>
                    <p className='font-medium text-gray-800'>
                        {displayFullName}
                    </p>
                </div>
            )}

            {/* Индикатор загрузки шрифтов */}
            {!fontsLoaded && status !== "error" && (
                <div className='mb-4 p-3 bg-blue-50 rounded-lg flex items-center gap-2'>
                    <Loader2 className='w-4 h-4 animate-spin text-blue-600' />
                    <p className='text-sm text-blue-800'>Подготовка штампа...</p>
                </div>
            )}

            {message && (
                <div
                    className={`p-4 rounded-lg mb-4 ${
                        status === "error"
                            ? "bg-red-100 text-red-800"
                            : status === "signed"
                            ? "bg-green-100 text-green-800"
                            : "bg-blue-100 text-blue-800"
                    }`}>
                    {message}
                </div>
            )}

            {certInfo && status === "signed" && (
                <div className='bg-green-50 border border-green-200 rounded-lg p-4 mb-4'>
                    <h4 className='font-semibold text-green-800 mb-2'>
                        ✓ Подписано:
                    </h4>
                    <p className='font-medium text-gray-800'>
                        {displayFullName || certInfo.name}
                    </p>
                    {certInfo.iin && (
                        <p className='text-sm text-gray-600'>
                            ИИН: {certInfo.iin}
                        </p>
                    )}
                    <p className='text-sm text-gray-600'>{certInfo.date}</p>
                </div>
            )}

            <div className='space-y-4'>
                {status !== "signed" && (
                    <button
                        onClick={signDocument}
                        disabled={
                            !pdfData || status === "signing" || !fontsLoaded
                        }
                        className={`w-full py-3 px-6 rounded-lg font-semibold flex items-center justify-center gap-2 transition-colors ${
                            !pdfData || status === "signing" || !fontsLoaded
                                ? "bg-gray-300 text-gray-500 cursor-not-allowed"
                                : "bg-indigo-600 hover:bg-indigo-700 text-white"
                        }`}>
                        {status === "signing" ? (
                            <>
                                <Loader2 className='w-5 h-5 animate-spin' />
                                Ожидание ЭЦП...
                            </>
                        ) : (
                            <>
                                <Shield className='w-5 h-5' />
                                Подписать через ЭЦП
                            </>
                        )}
                    </button>
                )}

                {status === "signed" && (
                    <>
                        {!(isCreatingDocument || isSigningDocument) && (
                            <div className='flex gap-2'>
                                <button
                                    onClick={downloadPdf}
                                    className='flex-1 py-2 px-4 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium flex items-center justify-center gap-2'>
                                    <Download className='w-4 h-4' />
                                    PDF с QR
                                </button>
                                <button
                                    onClick={downloadCms}
                                    className='flex-1 py-2 px-4 bg-green-600 hover:bg-green-700 text-white rounded-lg font-medium flex items-center justify-center gap-2'>
                                    <Download className='w-4 h-4' />
                                    CMS
                                </button>
                            </div>
                        )}

                        {(isCreatingDocument || isSigningDocument) && (
                            <button
                                onClick={handleComplete}
                                className='w-full py-3 px-6 bg-green-600 hover:bg-green-700 text-white rounded-lg font-semibold flex items-center justify-center gap-2'>
                                <CheckCircle className='w-5 h-5' />
                                Продолжить
                            </button>
                        )}
                    </>
                )}
            </div>

            <div className='mt-4 p-3 bg-yellow-50 border border-yellow-200 rounded-lg'>
                <p className='text-sm text-yellow-800'>
                    <strong>Требования:</strong> NCALayer должен быть установлен
                    и запущен на вашем компьютере.
                </p>
            </div>
        </div>
    );
}
