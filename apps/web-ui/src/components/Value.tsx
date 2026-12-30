import { useState } from "react";
import { humanField, reveal } from "../describe.js";

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => typeof v !== "object" || v === null;

function Scalar({ value }: { value: unknown }) {
    if (value === undefined) {
        return <span className="faint">not set</span>;
    }
    if (value === null || value === "") {
        return <span className="faint">{value === null ? "null" : "empty text"}</span>;
    }
    if (typeof value === "string") {
        return <span className="text-value">{reveal(value)}</span>;
    }
    return <>{String(value)}</>;
}

function Tree({ value }: { value: unknown }) {
    if (isScalar(value)) {
        return <Scalar value={value} />;
    }

    if (Array.isArray(value)) {
        if (value.length === 0) {
            return <span className="faint">empty list</span>;
        }
        // The column list is the union of all keys, so no field is dropped from the table
        const columns = value.every(isObject)
            ? [...new Set(value.flatMap((row) => Object.keys(row as object)))]
            : [];
        if (columns.length > 0 && columns.length <= 6) {
            return (
                <div className="scroll-x">
                    <table className="value-table">
                        <thead>
                            <tr>
                                {columns.map((c) => (
                                    <th key={c}>{reveal(humanField(c))}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {value.map((row, i) => (
                                <tr key={i}>
                                    {columns.map((c) => (
                                        <td key={c}>
                                            <Tree value={(row as Record<string, unknown>)[c]} />
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            );
        }
        return (
            <ol className="value-list">
                {value.map((item, i) => (
                    <li key={i}>
                        <Tree value={item} />
                    </li>
                ))}
            </ol>
        );
    }

    const entries = Object.entries(value as object);
    if (entries.length === 0) {
        return <span className="faint">nothing</span>;
    }
    return (
        <dl className="value-fields">
            {entries.map(([key, v]) => (
                <div key={key} className={isScalar(v) ? undefined : "nested"}>
                    <dt>{reveal(humanField(key))}</dt>
                    <dd>
                        <Tree value={v} />
                    </dd>
                </div>
            ))}
        </dl>
    );
}

/** Renders any JSON readably, without leaving anything out. The exact JSON is one click away. */
export function Value({ value }: { value: unknown }) {
    const [raw, setRaw] = useState(false);
    return (
        <div className="value">
            <div className="value-body" tabIndex={0}>
                {raw ? <pre>{reveal(JSON.stringify(value, null, 2) ?? "undefined")}</pre> : <Tree value={value} />}
            </div>
            {!isScalar(value) && (
                <button type="button" className="link" onClick={() => setRaw(!raw)}>
                    {raw ? "Show as a table" : "Show exact JSON"}
                </button>
            )}
        </div>
    );
}
