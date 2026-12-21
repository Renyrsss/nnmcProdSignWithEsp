import { fetchAllPages } from "./pagination";

// Get subdivisions, optionally filtered by department ID
export const getSubdivisions = (departmentId = null) =>
    fetchAllPages("/subdivisions", {
        sort: "name",
        populate: "department",
        ...(departmentId
            ? { "filters[department][id][$eq]": departmentId }
            : {}),
    });
