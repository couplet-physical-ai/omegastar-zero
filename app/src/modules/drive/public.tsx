// `/drive/s/<token>`: what a public link opens, with no sign-in. A file downloads; a folder lists its content and,
// for links that allow it, takes new files. A password, when the link has one, is asked first.
import { useEffect, useId, useRef, useState } from "react";

import { api, ApiError } from "../../api/client";
import { Button, EmptyState, Input, Skeleton } from "../../ui";
import { driveApi, errorText, isCode, publicContentPath } from "./api";
import { formatBytes, formatDate, formatWhen, plural } from "./format";
import { ErrorLine, FileIcon } from "./parts";
import type { DrivePublicLink } from "./types";
import "./drive.css";

function Password({ wrong, onSubmit }: { wrong: boolean; onSubmit: (password: string) => void }) {
  const [value, setValue] = useState("");
  const id = useId();
  return (
    <form
      className="drive-stack drive-public__password"
      onSubmit={(event) => {
        event.preventDefault();
        if (value) onSubmit(value);
      }}
    >
      <p>This link needs a password.</p>
      <div className="ui-field">
        <label className="ui-field__label" htmlFor={id}>
          Password
        </label>
        <Input id={id} type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} aria-invalid={wrong || undefined} autoFocus />
        {wrong ? <span className="ui-field__error">That password is not right.</span> : null}
      </div>
      <div>
        <Button type="submit" variant="primary" disabled={!value}>
          Open
        </Button>
      </div>
    </form>
  );
}

function AddFiles({ token, password, onAdded }: { token: string; password: string; onAdded: (names: string[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (files: File[]) => {
    setBusy(true);
    setError(null);
    const names: string[] = [];
    try {
      for (const file of files) names.push((await driveApi.publicUpload(token, file, password)).name);
      onAdded(names);
    } catch (failure) {
      setError(errorText(failure));
      if (names.length) onAdded(names);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input ref={input} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (files.length) void send(files);
      }} />
      <Button variant="primary" icon="upload" busy={busy} onClick={() => input.current?.click()} title="Up to 32 MB each">
        Add files
      </Button>
      {error ? <ErrorLine>{error}</ErrorLine> : null}
    </>
  );
}

/** The public link page; works signed in or not. */
export default function PublicLink({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [path, setPath] = useState("");
  const [round, setRound] = useState(0);
  const [state, setState] = useState<{ key: string; link: DrivePublicLink | null; error: unknown }>({ key: "", link: null, error: null });
  const [added, setAdded] = useState<string[]>([]);
  const key = `${token}/${path}/${password}/${round}`;
  useEffect(() => {
    let live = true;
    driveApi.publicLink(token, path, password).then(
      (link) => live && setState({ key, link, error: null }),
      (error: unknown) => live && setState({ key, link: null, error }),
    );
    return () => {
      live = false;
    };
  }, [token, path, password, key]);
  const fresh = state.key === key;
  const link = fresh ? state.link : null;
  const error = fresh ? state.error : null;
  const href = (sub?: string) => api.url(publicContentPath(token, sub, password));

  let body;
  if (error && isCode(error, "drive_password_required")) body = <Password wrong={Boolean(password)} onSubmit={setPassword} />;
  else if (error && error instanceof ApiError && (error.code === "drive_link_expired" || error.status === 410)) body = <EmptyState icon="link" title="This link does not work any more" body="It ended or was turned off. Ask whoever sent it for a new one." />;
  else if (error) body = <ErrorLine onRetry={() => setRound((n) => n + 1)}>{errorText(error)}</ErrorLine>;
  else if (!link) body = <Skeleton height={120} />;
  else if (link.kind === "file") {
    body = (
      <div className="drive-nopreview">
        <FileIcon item={{ kind: "file", name: link.name, mime_type: null }} size={40} />
        <p className="drive-name">{link.name}</p>
        <a className="ui-btn ui-btn--primary" href={href(path)} download={link.name}>
          Download
        </a>
      </div>
    );
  } else {
    const canAdd = link.role === "edit" || link.role === "upload";
    const parts = path.split("/").filter(Boolean);
    body = (
      <div className="drive-stack">
        {parts.length ? (
          <nav className="drive-crumbs" aria-label="Folder path">
            <ol>
              <li className="drive-crumbs__part">
                <button type="button" className="drive-crumbs__link" onClick={() => setPath("")}>
                  Top
                </button>
                <span className="drive-crumbs__sep" aria-hidden="true">
                  /
                </span>
              </li>
              {parts.map((part, index) => (
                <li key={`${index}-${part}`} className="drive-crumbs__part">
                  {index < parts.length - 1 ? (
                    <>
                      <button type="button" className="drive-crumbs__link" onClick={() => setPath(`/${parts.slice(0, index + 1).join("/")}`)}>
                        {part}
                      </button>
                      <span className="drive-crumbs__sep" aria-hidden="true">
                        /
                      </span>
                    </>
                  ) : (
                    <span aria-current="location">{part}</span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
        ) : null}
        {link.role === "upload" ? <p>Add files for the person who sent this link. You will not see what others added.</p> : null}
        {(canAdd && !parts.length) || (link.role !== "upload" && link.items.length) ? (
          <div className="drive-actions">
            {canAdd && !parts.length ? (
              <AddFiles
                token={token}
                password={password}
                onAdded={(names) => {
                  setAdded((was) => [...was, ...names]);
                  setRound((n) => n + 1);
                }}
              />
            ) : null}
            {link.role !== "upload" && link.items.length ? (
              <a className="ui-btn" href={href(path)} download={`${parts.at(-1) ?? link.name}.zip`}>
                Download all as zip
              </a>
            ) : null}
          </div>
        ) : null}
        {added.length ? <p role="status">Added {plural(added.length, "file")}: {added.join(", ")}.</p> : null}
        {link.role !== "upload" ? (
          link.items.length ? (
            <ul className="drive-public__list" aria-label={`In ${link.name}`}>
              {link.items.map((item) => (
                <li key={item.path} className="drive-public__row">
                  <FileIcon item={{ kind: item.kind, name: item.name, mime_type: item.mime_type }} />
                  {item.kind === "folder" ? (
                    <button type="button" className="drive-name" onClick={() => setPath(item.path)}>
                      {item.name}
                    </button>
                  ) : (
                    <a className="drive-name" href={href(item.path)} download={item.name}>
                      {item.name}
                    </a>
                  )}
                  <span className="drive-muted drive-small">{[item.kind === "file" ? formatBytes(item.size) : null, formatWhen(item.modified_at)].filter(Boolean).join(" · ")}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="drive-muted">This folder is empty.</p>
          )
        ) : null}

      </div>
    );
  }
  return (
    <main className="drive-public">
      <header className="drive-public__head">
        <h1 className="drive-public__title">{link?.name ?? "Shared with you"}</h1>
        {link?.expires_at ? <p className="drive-muted drive-small">This link works until {formatDate(link.expires_at)}.</p> : null}
      </header>
      {body}
    </main>
  );
}
