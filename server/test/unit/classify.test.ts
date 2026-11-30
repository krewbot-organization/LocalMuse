// Which app actions ask before they run (design §15, I2).
import { describe, expect, test } from "bun:test";
import { classify, involvesOthers, runsByDefault } from "../../src/apps/classify.ts";

describe("classify", () => {
  test.each([
    ["GMAIL_FETCH_EMAILS", "read"],
    ["list_sent_messages", "read"],
    ["getIssue", "read"],
    ["get_workflow_run", "read"],
    ["list_workflow_runs", "read"],
    ["list_releases", "read"],
    ["create_issue", "change"],
    ["NOTION_UPDATE_PAGE", "change"],
    ["GMAIL_ADD_LABEL_TO_EMAIL", "change"],
    ["GOOGLECALENDAR_CREATE_EVENT", "change"],
    ["GMAIL_CREATE_EMAIL_DRAFT", "change"],
    ["move_file", "change"],
    ["archive_thread", "change"],
    ["create_message_in_channel", "consequential"],
    ["add_member_to_team", "consequential"],
    ["GMAIL_SEND_EMAIL", "consequential"],
    ["SLACK_CHAT_POST_MESSAGE", "consequential"],
    ["sendMessage", "consequential"],
    ["create_comment", "consequential"],
    ["delete_issue", "consequential"],
    ["GOOGLEDRIVE_ADD_FILE_SHARING_PREFERENCE", "consequential"],
    ["update_permissions", "consequential"],
    ["add_collaborator", "consequential"],
    ["create_payment_intent", "consequential"],
    ["create_refund", "consequential"],
    ["merge_pull_request", "consequential"],
    ["deploy_site", "consequential"],
    ["frobnicate", "consequential"],
    // From the security and UX reviews (2026-11-15).
    ["LINKEDIN_CREATE_LINKED_IN_POST", "consequential"],
    ["VERCEL_CREATE_NEW_DEPLOYMENT", "consequential"],
    ["DROPBOX_CREATE_SHARED_LINK", "consequential"],
    ["create_share_link", "consequential"],
    ["GMAIL_MOVE_TO_TRASH", "consequential"],
    ["create_a_deploy_key", "consequential"],
    ["create_a_public_ssh_key_for_the_authenticated_user", "consequential"],
    ["create_api_key", "consequential"],
    ["generate_api_token", "consequential"],
    ["create_or_update_secret", "consequential"],
    ["add_user_to_team", "consequential"],
    ["update_user_role", "consequential"],
    ["create_a_repository_webhook", "consequential"],
    ["create_a_deployment", "consequential"],
    ["create_a_release", "consequential"],
    ["create_a_workflow_dispatch_event", "consequential"],
    ["create_transfer", "consequential"],
    ["create_charge", "consequential"],
    ["create_subscription", "consequential"],
    ["schedule_send", "consequential"],
    ["close_account", "consequential"],
    ["execute_query", "consequential"],
    ["run_sql_query", "consequential"],
    ["d1_database_query", "consequential"],
    ["approve_pull_request", "consequential"],
    ["COMPOSIO_MULTI_EXECUTE_TOOL", "consequential"],
    ["COMPOSIO_REMOTE_BASH_TOOL", "consequential"],
  ] as const)("%s → %s", (name, kind) => {
    expect(classify(name)).toBe(kind);
  });

  test("hints decide only what the name doesn't", () => {
    expect(classify("frobnicate", { readOnly: true })).toBe("read");
    expect(classify("tidy_workspace", { destructive: true })).toBe("consequential");
    // The name wins over a contradictory hint, in both directions.
    expect(classify("send_invoice", { readOnly: true })).toBe("consequential");
    expect(classify("execute_sql", { readOnly: true })).toBe("consequential");
    expect(classify("make_admin", { readOnly: true })).toBe("consequential");
    expect(classify("trigger_workflow", { readOnly: true })).toBe("consequential");
  });

  test("askEveryChange: only reads run without asking", () => {
    expect(runsByDefault("create_issue", {})).toBe(true);
    expect(runsByDefault("create_issue", {}, true)).toBe(false);
    expect(runsByDefault("list_issues", {}, true)).toBe(true);
  });

  test("input with other people on it", () => {
    expect(involvesOthers({ summary: "Dentist", attendees: ["anna@x.com"] })).toBe(true);
    expect(involvesOthers({ summary: "Dentist", attendees: [] })).toBe(false);
    expect(involvesOthers({ summary: "Focus", sendUpdates: "none" })).toBe(false);
    expect(involvesOthers({ title: "x", to: "a@b.c" })).toBe(true);
    expect(involvesOthers({ title: "x" })).toBe(false);
  });
});
