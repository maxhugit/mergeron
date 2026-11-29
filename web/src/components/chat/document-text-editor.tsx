import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { readLibraryFile, type LibraryEntry } from '@/lib/document-library-api';
export function DocumentEdit({
  project,
  agent,
  copy,
  entry,
  name,
  onSave,
}: {
  project: string;
  agent: string;
  copy: string;
  entry: LibraryEntry;
  name: string;
  onSave: (content: string, hash: string) => Promise<unknown>;
}) {
  const { t } = useTranslation('workspaces');
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [hash, setHash] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  if (!/\.(md|txt|csv|json|html|css|js|ts|xml|yaml|yml)$/i.test(name))
    return null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={async () => {
          setPending(true);
          setError('');
          try {
            const file = await readLibraryFile(
              project,
              agent,
              copy,
              entry.id,
              name,
            );
            const bytes = Uint8Array.from(atob(file.content), (char) =>
              char.charCodeAt(0),
            );
            setText(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            setHash(file.sha256);
            setOpen(true);
          } catch (error) {
            setError((error as Error).message);
            setOpen(true);
          } finally {
            setPending(false);
          }
        }}
        disabled={pending}
      >
        {t('documentsEdit')}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!pending) setOpen(value);
        }}
      >
        <DialogContent className="sm:max-w-2xl">
          <DialogTitle className="break-all">{name}</DialogTitle>
          <DialogDescription>
            {t('documentsDirectDescription')}
          </DialogDescription>
          <textarea
            aria-label={t('documentsContent')}
            className="h-[50dvh] min-w-0 resize-y rounded border bg-background p-2 font-mono text-xs"
            value={text}
            onChange={(event) => setText(event.target.value)}
            disabled={!hash || pending}
          />
          {error && (
            <p role="alert" className="break-words text-xs text-destructive">
              {error}
            </p>
          )}
          <Button
            disabled={!hash || pending}
            onClick={async () => {
              setPending(true);
              try {
                let content = '';
                for (const byte of new TextEncoder().encode(text))
                  content += String.fromCharCode(byte);
                await onSave(btoa(content), hash);
                setOpen(false);
              } catch (error) {
                setError((error as Error).message);
              } finally {
                setPending(false);
              }
            }}
          >
            {t('documentsSave')}
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
