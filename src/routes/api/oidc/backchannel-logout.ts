import { createFileRoute } from "@tanstack/react-router";
import { handleBackchannelLogout } from "~/server/auth/backchannel-logout";

/** OIDC Back-Channel Logout 1.0 receiver (`oidc` mode only). Posted by the IdP's server, no cookies. */
export const Route = createFileRoute("/api/oidc/backchannel-logout")({
  server: {
    handlers: {
      POST: ({ request }) => handleBackchannelLogout(request),
    },
  },
});
