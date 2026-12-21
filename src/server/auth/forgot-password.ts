/**
 * "Forgot password?" (POST /api/auth/forgot-password, and its older name /api/auth/magic-link).
 *
 * The business the sign-in page belongs to may not be allowed to email the link (a login shared
 * with other businesses, and no install-wide email: src/server/services/account-mail.ts). Then it
 * names a business the person owns (`relayTo`), and the request is asked there instead, for their
 * sign-in email. The browser gets the same answer either way.
 */
import { BUSINESS_HEADER } from "../business-id";
import { ForgotPasswordInput } from "../ops/auth";
import { callOp, opResponse, readJson } from "../rpc";

export async function forgotPasswordResponse(request: Request): Promise<Response> {
  const input = await readJson(request, ForgotPasswordInput);
  const result = await callOp(request, "auth.forgotPassword", input);
  if (!result.ok) return opResponse(result);
  const { relayTo, ...answer } = result.data;
  if (relayTo) {
    const headers = new Headers(request.headers);
    headers.set(BUSINESS_HEADER, relayTo.businessId);
    // Once: the owned business sends it (or nothing); its answer isn't shown.
    await callOp(new Request(request.url, { method: "POST", headers }), "auth.forgotPassword", {
      email: relayTo.email,
      identifier: undefined,
      username: undefined,
    }).catch((err) => console.warn("Password reset through another business failed:", err));
  }
  return opResponse({ ...result, data: answer });
}
