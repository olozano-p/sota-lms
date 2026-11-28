import { createFileRoute, notFound } from "@tanstack/react-router";
import { listThreads } from "~/server/queries/forum";
import { NewThreadForm } from "~/components/forum/NewThreadForm";

export const Route = createFileRoute("/_authed/courses/$courseSlug/forum/new")({
  // The listing's gate doubles as the "may post here" check and says who moderates.
  loader: async ({ params }) => {
    const data = await listThreads({ data: { courseSlug: params.courseSlug, page: 1 } });
    if (!data) throw notFound();
    return { moderator: data.moderator };
  },
  component: NewCourseThreadPage,
});

function NewCourseThreadPage() {
  const { courseSlug } = Route.useParams();
  const { moderator } = Route.useLoaderData();
  return <NewThreadForm courseSlug={courseSlug} moderator={moderator} />;
}
