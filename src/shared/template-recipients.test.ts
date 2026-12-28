import { describe, expect, it } from "vite-plus/test";
import { recipientsNotOnClient, templateEmailAddresses } from "./template-recipients";

describe("recipientsNotOnClient (#1499)", () => {
  const client = ["billing@example.com", "jane@example.com"];

  it("is empty when the template has no email options or no addresses of its own", () => {
    expect(recipientsNotOnClient(null, client)).toEqual([]);
    expect(recipientsNotOnClient({ to: "", cc: "", subject: "Hi" }, client)).toEqual([]);
  });

  it("is empty when every To and Cc address is the client's, whatever the case", () => {
    expect(
      recipientsNotOnClient({ to: "Billing@Example.com", cc: "JANE@example.com" }, client),
    ).toEqual([]);
  });

  it("lists the To and Cc addresses that aren't the client's email or a contact's", () => {
    expect(
      recipientsNotOnClient(
        {
          to: "billing@example.com, old@example.org",
          cc: "ap@example.org; jane@example.com",
        },
        client,
      ),
    ).toEqual(["old@example.org", "ap@example.org"]);
  });

  it("lists an address once, as first written, when it's in both To and Cc", () => {
    expect(recipientsNotOnClient({ to: "Old@Example.org", cc: "old@example.org" }, client)).toEqual(
      ["Old@Example.org"],
    );
  });

  it("treats every address as foreign when the client has no email", () => {
    expect(recipientsNotOnClient({ to: "jane@example.com" }, [null, undefined, ""])).toEqual([
      "jane@example.com",
    ]);
  });

  it("ignores To and Cc that aren't text", () => {
    expect(templateEmailAddresses({ to: 5, cc: ["a@example.com"] })).toEqual([]);
  });
});
