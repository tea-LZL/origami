import { describe, expect, it } from "vitest";
import type { Mailbox } from "./types";
import { flattenFolderTree, folderRoleHue, sidebarFolderRows, sidebarFolders, sidebarTree } from "./folderNav";

function folder(partial: Partial<Mailbox> & Pick<Mailbox, "id" | "name" | "role">): Mailbox {
  return {
    accountId: "acct",
    subscribed: true,
    total: 1,
    unread: 0,
    sourceIds: [],
    ...partial,
  };
}

describe("sidebarFolders", () => {
  it("orders role folders then user folders and hides Gmail system mailboxes", () => {
    const folders = [
      folder({ id: "all", name: "[Gmail]/All Mail", role: "Other" }),
      folder({ id: "work", name: "Work", role: "Other" }),
      folder({ id: "trash", name: "[Gmail]/Trash", role: "Trash" }),
      folder({ id: "inbox", name: "INBOX", role: "Inbox" }),
      folder({ id: "important", name: "[Gmail]/Important", role: "Other" }),
      folder({ id: "sent", name: "[Gmail]/Sent Mail", role: "Sent" }),
    ];

    expect(sidebarFolders(folders).map((item) => item.id)).toEqual([
      "inbox",
      "sent",
      "trash",
      "work",
    ]);
  });

  it("sorts user folders by label, case-insensitively and naturally", () => {
    const folders = [
      folder({ id: "zeta", name: "zeta", role: "Other" }),
      folder({ id: "inbox", name: "INBOX", role: "Inbox" }),
      folder({ id: "beta", name: "beta", role: "Other" }),
      folder({ id: "ten", name: "Projects 10", role: "Other" }),
      folder({ id: "two", name: "Projects 2", role: "Other" }),
      folder({ id: "alpha", name: "Alpha", role: "Other" }),
    ];

    expect(sidebarFolders(folders).map((item) => item.id)).toEqual([
      "inbox",
      "alpha",
      "beta",
      "two",
      "ten",
      "zeta",
    ]);
  });

  it("nests user folders and rolls unread into a collapsed parent", () => {
    const folders = [
      folder({ id: "inbox", name: "INBOX", role: "Inbox", unread: 2 }),
      folder({ id: "work", name: "Work", role: "Other", unread: 1 }),
      folder({ id: "acme", name: "Work/Acme", role: "Other", unread: 3, total: 5 }),
    ];
    const tree = sidebarTree(folders);
    const collapsed = flattenFolderTree(tree, new Set());
    expect(collapsed.map((row) => row.id)).toEqual(["inbox", "work"]);
    expect(collapsed[1]?.label).toBe("Work");
    expect(collapsed[1]?.unread).toBe(4);
    expect(collapsed[1]?.expandable).toBe(true);

    const expanded = flattenFolderTree(tree, new Set(["Work"]));
    expect(expanded.map((row) => row.id)).toEqual(["inbox", "work", "acme"]);
    expect(expanded[1]?.unread).toBe(1);
    expect(expanded[2]?.label).toBe("Acme");
    expect(expanded[2]?.depth).toBe(1);
  });

  it("creates a virtual parent when only the child mailbox exists", () => {
    const folders = [
      folder({ id: "acme", name: "Work/Acme", role: "Other", unread: 3 }),
    ];
    const rows = flattenFolderTree(sidebarTree(folders), new Set());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("virtual:Work");
    expect(rows[0]?.unread).toBe(3);
    expect(rows[0]?.folder).toBeNull();
  });
});

describe("sidebarFolderRows", () => {
  it("uses_sidebar_labels_not_imap_names_and_hides_gmail_system_mailboxes", () => {
    const folders = [
      folder({ id: "all", name: "[Gmail]/All Mail", role: "Other" }),
      folder({ id: "inbox", name: "INBOX", role: "Inbox" }),
      folder({ id: "work", name: "Work", role: "Other" }),
      folder({ id: "acme", name: "Work/Acme", role: "Other" }),
    ];
    const rows = sidebarFolderRows(folders);
    expect(rows.map((row) => ({ id: row.id, label: row.label }))).toEqual([
      { id: "inbox", label: "Inbox" },
      { id: "work", label: "Work" },
      { id: "acme", label: "Acme" },
    ]);
    expect(rows.every((row) => row.folder != null)).toBe(true);
  });
});

describe("folderRoleHue", () => {
  it("folder_role_hue_maps_specials", () => {
    expect(folderRoleHue("Inbox")).toBe("inbox");
    expect(folderRoleHue("Drafts")).toBe("drafts");
    expect(folderRoleHue("Sent")).toBe("sent");
    expect(folderRoleHue("Junk")).toBe("junk");
    expect(folderRoleHue("Trash")).toBe("trash");
    expect(folderRoleHue("Archive")).toBe("archive");
    expect(folderRoleHue("Other")).toBe("neutral");
    expect(folderRoleHue(null)).toBe("neutral");
  });

  it("semantic_surfaces_have_text", () => {
    const folders = [folder({ id: "inbox", name: "INBOX", role: "Inbox" })];
    const rows = flattenFolderTree(sidebarTree(folders), new Set());
    // The hue is decoration; the node label is the accessible name source.
    expect(rows[0]?.label).toBe("Inbox");
  });
});

