import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useI18n } from "~/i18n";
import { createThread } from "~/server/mutations/forum";
import { RichTextField } from "~/components/editor/RichTextField";
import { Alert } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { ForumLink, forumPath } from "./links";
import { forumError } from "./errors";
import { useForumUpload } from "./upload";

export function NewThreadForm({
  courseSlug,
  moderator,
}: {
  courseSlug: string | null;
  /** Moderators may open a fixed thread: pinned on top, no replies. */
  moderator: boolean;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const create = useServerFn(createThread);
  const upload = useForumUpload(courseSlug);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [fixed, setFixed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (title.trim().length < 3) return setError(t("forum.thread.title.short"));
    if (!body.trim()) return setError(t("forum.reply.empty"));
    setBusy(true);
    try {
      const { id } = await create({
        data: { courseSlug, title: title.trim(), bodyMd: body, fixed: moderator && fixed },
      });
      await navigate({ to: forumPath(courseSlug, { kind: "thread", threadId: id }) });
    } catch (e) {
      setError(forumError(t, e));
      setBusy(false);
    }
  };

  return (
    <div className="flex w-full max-w-3xl flex-col gap-6">
      <div className="flex flex-col gap-3">
        <ForumLink
          courseSlug={courseSlug}
          dest={{ kind: "index" }}
          className="label inline-flex h-8 items-center self-start rounded-sm bg-tint px-2 text-muted-foreground no-underline hover:text-foreground hover:no-underline"
        >
          ← {t("forum.title")}
        </ForumLink>
        <h1>{t("forum.newThread")}</h1>
      </div>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={t("forum.thread.title")}>
          {(c) => (
            <Input
              {...c}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("forum.thread.title.placeholder")}
              maxLength={200}
              autoFocus
            />
          )}
        </Field>
        <Field label={t("forum.thread.body")}>
          {(c) => (
            <RichTextField
              id={c.id}
              value={body}
              onChange={setBody}
              placeholder={t("forum.thread.body.placeholder")}
              upload={upload}
              minHeightClass="min-h-48"
            />
          )}
        </Field>
        {moderator ? (
          <Checkbox
            checked={fixed}
            onChange={(e) => setFixed(e.target.checked)}
            label={t("forum.thread.fixed")}
            description={t("forum.thread.fixed.hint")}
          />
        ) : null}
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        <div>
          <Button type="submit" loading={busy}>
            {t("forum.thread.create")}
          </Button>
        </div>
      </form>
    </div>
  );
}
