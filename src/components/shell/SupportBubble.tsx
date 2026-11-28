import { useId, useState } from "react";
import { LifeBuoy, Mail, X } from "lucide-react";
import { useBrand } from "~/components/theme/Slot";
import { Button, buttonVariants } from "~/components/ui/button";
import { useI18n } from "~/i18n";
import { cn } from "~/lib/cn";

// Bottom-right corner, clear of the notch and the home indicator on phones.
const corner =
  "right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1rem,env(safe-area-inset-bottom))]";

/**
 * A quiet «Technical support» button in the corner of every signed-in page, shown when the theme
 * sets `supportEmail`. It opens a native popover (Escape and a click outside close it) with the
 * address and a mailto link that carries the page the person was on.
 */
export function SupportBubble() {
  const { supportEmail, name } = useBrand();
  const { t } = useI18n();
  const panelId = useId();
  const titleId = useId();
  const [pageUrl, setPageUrl] = useState("");
  if (!supportEmail) return null;

  const label = t("support.label");
  const body = pageUrl ? `\n\n\n---\n${t("support.body", { url: pageUrl })}` : "";
  const mailto =
    `mailto:${supportEmail}?subject=${encodeURIComponent(`${label} — ${name}`)}` +
    (body ? `&body=${encodeURIComponent(body)}` : "");

  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        popoverTarget={panelId}
        aria-label={label}
        title={label}
        onClick={() => setPageUrl(window.location.href)}
        className={cn("fixed z-40 print:hidden", corner)}
      >
        <LifeBuoy aria-hidden="true" />
        <span className="hidden sm:inline">{label}</span>
      </Button>
      <div
        id={panelId}
        popover="auto"
        aria-labelledby={titleId}
        className={cn(
          "fixed inset-auto m-0 w-80 max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-lg border bg-card p-4 text-card-foreground open:flex",
          "right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(max(1rem,env(safe-area-inset-bottom))_+_3rem)]",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id={titleId} className="label text-muted-foreground">
            {label}
          </h2>
          <Button
            size="icon-sm"
            variant="ghost"
            popoverTarget={panelId}
            popoverTargetAction="hide"
            aria-label={t("common.close")}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
        <p className="font-serif text-sm">{t("support.lead")}</p>
        <p className="text-sm break-all select-all">{supportEmail}</p>
        <a href={mailto} className={cn(buttonVariants({ size: "sm" }), "self-start no-underline")}>
          <Mail aria-hidden="true" />
          {t("support.write")}
        </a>
      </div>
    </>
  );
}
