// OMZ's own comments on a file or folder, with @mentions, the same composer Tasks uses.
import { type KeyboardEvent, useState } from "react";

import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Avatar, Button, FormStatus, formKey, IconButton, MentionInput, MentionText, Spinner, SubmitButton, useForm } from "../../ui";
import { driveApi, errorText } from "./api";
import { formatDateTime, formatWhen } from "./format";
import { Confirm, ErrorLine } from "./parts";
import { useDrive } from "./state";
import type { DriveComment, DriveItem } from "./types";

const COMMENT_RULES = { body: { label: "Comment", required: true, maxLength: 10_000, requiredMessage: "Write something first." } };
const isSubmitKey = (event: KeyboardEvent) => event.key === "Enter" && (event.metaKey || event.ctrlKey);

function Composer({ initial, label, submit, keyName, onSave, onCancel }: { initial: string; label: string; submit: string; keyName: string | null; onSave: (body: string) => Promise<unknown>; onCancel?: () => void }) {
  const form = useForm({
    formKey: keyName,
    initial: { body: initial },
    rules: COMMENT_RULES,
    afterSuccess: "reset",
    onSubmit: (values: { body: string }) => onSave(values.body.trim()),
  });
  const body = form.field("body");
  return (
    <form {...form.formProps} className="drive-composer">
      <FormStatus form={form} />
      <MentionInput
        id={body.id}
        name={body.name}
        aria-label={label}
        required={body.required}
        aria-required={body.required || undefined}
        aria-invalid={body.error ? true : undefined}
        aria-describedby={body.describedBy}
        value={body.value}
        rows={2}
        placeholder="Write a comment. Type @ to mention someone."
        onChange={body.onChange}
        onKeyDown={(event) => {
          if (isSubmitKey(event)) {
            event.preventDefault();
            void form.submit();
          }
        }}
      />
      {body.error ? (
        <span className="ui-field__error" id={`${body.id}-error`}>
          {body.error}
        </span>
      ) : null}
      <div className="drive-composer__actions">
        <span className="drive-muted drive-small">Ctrl + Enter sends</span>
        {onCancel ? (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <SubmitButton form={form} size="sm">
          {submit}
        </SubmitButton>
      </div>
    </form>
  );
}

function CommentRow({ item, comment, mine, mayDelete, onChanged }: { item: DriveItem; comment: DriveComment; mine: boolean; mayDelete: boolean; onChanged: () => void }) {
  const { navigate } = useRouter();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  return (
    <li className="drive-comment">
      <Avatar name={comment.author_name} src={comment.author_id ? `/api/v1/people/${encodeURIComponent(comment.author_id)}/photo` : null} size={24} />
      <div className="drive-comment__main">
        <div className="drive-comment__head">
          <span className="drive-comment__author">{comment.author_name}</span>
          <time dateTime={comment.created_at} title={formatDateTime(comment.created_at)} className="drive-muted drive-small">
            {formatWhen(comment.created_at)}
            {comment.edited_at ? " · edited" : ""}
          </time>
          <span className="drive-comment__tools">
            {mine && !editing ? <IconButton icon="pencil" size="sm" label="Edit comment" onClick={() => setEditing(true)} /> : null}
            {mayDelete ? <IconButton icon="trash" size="sm" label="Delete comment" onClick={() => setRemoving(true)} /> : null}
          </span>
        </div>
        {editing ? (
          <Composer
            initial={comment.body}
            label="Edit comment"
            submit="Save"
            keyName={null}
            onCancel={() => setEditing(false)}
            onSave={async (body) => {
              await driveApi.editComment(item.id, comment.id, body);
              setEditing(false);
              onChanged();
            }}
          />
        ) : (
          <div className="drive-comment__body">
            <MentionText text={comment.body} onOpen={navigate} />
          </div>
        )}
      </div>
      {removing ? (
        <Confirm
          title="Delete this comment?"
          confirm="Delete"
          danger
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            await driveApi.deleteComment(item.id, comment.id);
            setRemoving(false);
            onChanged();
          }}
        />
      ) : null}
    </li>
  );
}

/** The comments of an item, oldest first, and a composer at the end. */
export function Comments({ item }: { item: DriveItem }) {
  const { me } = useSession();
  const { version, can, changed } = useDrive();
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => driveApi.comments(item.id), `${item.id}/${version}/${round}`);
  const list = loaded.data?.items ?? [];
  const reload = () => {
    setRound((n) => n + 1);
    changed();
  };
  return (
    <section className="drive-comments" aria-label="Comments">
      {loaded.error && !loaded.data ? <ErrorLine onRetry={loaded.reload}>Comments did not load. {errorText(loaded.error)}</ErrorLine> : null}
      {!loaded.data && !loaded.error ? <Spinner label="Loading comments" /> : null}
      {loaded.data && !list.length ? <p className="drive-muted">{can.write ? "No comments yet. Write the first one below." : "No comments yet."}</p> : null}
      {list.length ? (
        <ol className="drive-comments__list">
          {list.map((comment) => (
            <CommentRow key={comment.id} item={item} comment={comment} mine={comment.author_id === me.id} mayDelete={comment.author_id === me.id || can.admin} onChanged={reload} />
          ))}
        </ol>
      ) : null}
      {can.write ? (
        <Composer
          initial=""
          label="New comment"
          submit="Comment"
          keyName={formKey("drive", "comment", item.id)}
          onSave={async (body) => {
            await driveApi.comment(item.id, body);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}
