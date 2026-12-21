import { fetchAllPages } from "./pagination";

export const getDepartments = () =>
    fetchAllPages("/departments", { sort: "name" });
