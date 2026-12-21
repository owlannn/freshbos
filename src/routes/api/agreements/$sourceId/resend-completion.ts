import { createFileRoute } from "@tanstack/react-router";
import { ResendCompletionInput } from "../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/agreements/:sourceId/resend-completion { signerSourceId }: resends a failed signed copy email (#934). */
export const Route = createFileRoute("/api/agreements/$sourceId/resend-completion")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, ResendCompletionInput.omit({ sourceId: true }));
        return callDb(request, "agreements.resendCompletion", {
          ...body,
          sourceId: params.sourceId,
        });
      },
    }),
  },
});
