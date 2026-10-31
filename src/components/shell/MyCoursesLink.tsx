import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useBrand } from "~/components/theme/Slot";
import { useI18n } from "~/i18n";
import type { Crumb } from "~/components/ui/page-header";

/** The «My courses» link: the theme's `myCoursesUrl` when set, else SOTA's own `/courses`. */
export function MyCoursesLink({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const { myCoursesUrl } = useBrand();
  return myCoursesUrl ? (
    <a href={myCoursesUrl} className={className}>
      {children}
    </a>
  ) : (
    <Link to="/courses" className={className}>
      {children}
    </Link>
  );
}

/** The first breadcrumb of every student page, following `myCoursesUrl` like `MyCoursesLink`. */
export function useMyCoursesCrumb(): Crumb {
  const { myCoursesUrl } = useBrand();
  const { t } = useI18n();
  const label = t("nav.courses");
  return myCoursesUrl ? { label, href: myCoursesUrl } : { label, link: { to: "/courses" } };
}
