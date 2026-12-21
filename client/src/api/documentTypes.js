import { fetchAllPages } from "./pagination";

export const getDocumentTypes = () =>
    fetchAllPages("/document-types", { sort: "name" });
