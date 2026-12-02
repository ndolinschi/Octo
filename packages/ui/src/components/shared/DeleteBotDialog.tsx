import type { Bot } from "@octo/agent-client";
import { useState } from "react";
import { errorMessage } from "../../lib/format";
import { afterBotDeleted } from "../../lib/route";
import { useBots } from "../../state/bots";
import { useNav } from "../../state/nav";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";

export type DeleteBotDialogProps = {
  bot: Bot | null;
  onClose(): void;
  onDeleted?: (() => void) | undefined;
};

/**
 * Shared confirmation dialog for deleting a bot from the sidebar, Settings → Bots, or the bot's Config panel.
 * Reads live bot state so Delete stays disabled while the bot is working or waiting, surfaces errors inline,
 * closes any open bot tabs, and notifies an optional `onDeleted` callback.
 */
export function DeleteBotDialog(props: DeleteBotDialogProps) {
  return (
    <Presence show={props.bot !== null}>
      {props.bot && <DeleteBotConfirm key={props.bot.id} bot={props.bot} onClose={props.onClose} onDeleted={props.onDeleted} />}
    </Presence>
  );
}

function DeleteBotConfirm(props: { bot: Bot; onClose(): void; onDeleted?: (() => void) | undefined }) {
  const bots = useBots();
  const nav = useNav();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const liveBot = bots.state.bots.find((b) => b.id === props.bot.id) ?? props.bot;
  const busy = liveBot.state === "working" || liveBot.state === "waiting";

  const handleClose = () => {
    if (!deleting) props.onClose();
  };

  const handleConfirm = async () => {
    if (deleting || busy) return;
    setDeleting(true);
    setError(null);
    try {
      const targetId = liveBot.id;
      await bots.deleteBot(targetId);
      props.onClose();
      afterBotDeleted(targetId, nav.workspace()?.closeBotTabs);
      props.onDeleted?.();
    } catch (e) {
      setError(errorMessage(e));
      setDeleting(false);
    }
  };

  return (
    <Dialog
      title={`Delete ${liveBot.name}?`}
      description="This removes the bot, its routines, and its library index. Files already written to disk are not erased."
      onClose={handleClose}
      footer={
        <>
          <Button variant="quiet" disabled={deleting} onClick={handleClose}>
            Cancel
          </Button>
          <Button variant="danger" disabled={deleting || busy} loading={deleting} onClick={() => void handleConfirm()}>
            Delete bot
          </Button>
        </>
      }
    >
      {error && <Notice tone="error">{error}</Notice>}
      {busy && <Notice tone="warn">Stop this bot before deleting it.</Notice>}
    </Dialog>
  );
}
