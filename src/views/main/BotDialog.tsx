import { useState } from "react";
import { Button } from "../../components/Button";
import { machineChoices, type BotMachine } from "../../lib/bot-homes";
import { Dialog, DialogDescription, DialogFooter, DialogTitle, Field, Input, OptionSelect, Textarea } from "../../components/ui";

/** Name, instructions, and the machine that will store the bot. */
export function BotDialog({
  machines,
  onClose,
  onCreate,
}: {
  machines: readonly BotMachine[];
  onClose: () => void;
  onCreate: (home: string, name: string, instructions: string) => void;
}) {
  const choices = machineChoices(machines);
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [home, setHome] = useState(choices[0]?.id ?? "");
  const ready = Boolean(name.trim() && instructions.trim());

  return (
    <Dialog label="New bot" onClose={onClose} width="md" zClass="z-[80]">
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          onCreate(home, name.trim(), instructions.trim());
        }}
      >
        <div>
          <DialogTitle>New bot</DialogTitle>
          <DialogDescription>A bot keeps its thread and notes on one machine.</DialogDescription>
        </div>
        <Field label="Name">
          <Input value={name} onChange={(event) => setName(event.target.value)} autoFocus />
        </Field>
        <Field label="Instructions">
          <Textarea value={instructions} onChange={(event) => setInstructions(event.target.value)} rows={5} />
        </Field>
        <Field label="Machine">
          <OptionSelect
            label="Machine"
            value={home}
            options={choices.map((row) => ({
              value: row.id,
              label: row.ready ? row.name : `${row.name} (offline)`,
              disabled: !row.ready,
            }))}
            onValueChange={setHome}
          />
        </Field>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!ready}>
            Create
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
