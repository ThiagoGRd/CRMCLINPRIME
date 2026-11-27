"use client";

import { useState, type RefObject } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { applyMetaTemplate, META_TEMPLATES } from "../../lib/ui-helpers";
import { FileText, Send, Zap } from "lucide-react";
import { CopilotBar } from "./copilot-bar";

type QuickReply = { id: string; shortcut: string; content: string };

export function ChatComposer({
  inputRef,
  text,
  setText,
  onSend,
  sending,
  suggestions,
  onOpenQuickReplies,
  channels,
  channelId,
  onChannel,
  channelLocked,
  maySend,
  patientId,
  patientName,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  text: string;
  setText: (t: string) => void;
  onSend: () => void;
  sending: boolean;
  suggestions: QuickReply[];
  onOpenQuickReplies: () => void;
  channels: { id: string; label: string; color: string }[];
  channelId: string;
  onChannel: (id: string) => void;
  channelLocked: boolean;
  maySend: boolean;
  patientId?: string;
  patientName?: string;
}) {
  const [tplOpen, setTplOpen] = useState(false);
  const current = channels.find((c) => c.id === channelId);

  function handleSelectTemplate(body: string) {
    const rendered = applyMetaTemplate(body, patientName);
    setText(rendered);
    setTplOpen(false);
    inputRef.current?.focus();
  }

  return (
    <div className="border-t border-white/[0.07] bg-[#151827]">
      {patientId && (
        <CopilotBar
          patientId={patientId}
          patientName={patientName}
          maySend={maySend}
          onSuggest={(suggested) => {
            setText(suggested);
            inputRef.current?.focus();
          }}
        />
      )}

      {/* Popup de respostas rápidas ao digitar "/" */}
      {maySend && suggestions.length > 0 && (
        <div className="mx-3 mt-2 overflow-hidden rounded-xl border border-white/[0.08] bg-popover shadow-xl">
          {suggestions.map((r) => (
            <button
              key={r.id}
              type="button"
              className="flex w-full items-start gap-2 border-b border-white/[.04] px-3 py-2 text-left text-sm outline-none last:border-0 hover:bg-white/[.04] focus-visible:bg-white/[.06]"
              onClick={() => {
                setText(r.content);
                inputRef.current?.focus();
              }}
            >
              <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span>
                <strong>/{r.shortcut}</strong> —{" "}
                <span className="text-muted-foreground">
                  {r.content.slice(0, 70)}
                  {r.content.length > 70 ? "…" : ""}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="px-2 pt-2 pb-2.5 sm:px-3">
        {channels.length > 0 && (
          <div className="mb-1.5 flex items-center justify-between gap-2 pl-1 text-[11px] text-muted-foreground">
            <div className="flex items-center gap-2">
              <span>Enviar por</span>
              {channelLocked ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] px-2.5 py-1 text-xs text-foreground">
                  <span aria-hidden className="size-1.5 rounded-full" style={{ background: current?.color ?? "#9ca3af" }} />
                  {current?.label ?? "Caixa selecionada"}
                </span>
              ) : (
                <Select value={current?.id ?? ""} onValueChange={(v) => onChannel(v ?? "")}>
                  <SelectTrigger size="sm" aria-label="Canal de envio" className="h-7 gap-1.5 rounded-full border-white/[0.08] bg-white/[0.03] px-2.5 text-xs">
                    <SelectValue placeholder="Escolha um canal">
                      <span aria-hidden className="size-1.5 rounded-full" style={{ background: current?.color ?? "#9ca3af" }} />
                      {current?.label ?? "Escolha um canal"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {channels.map((ch) => (
                      <SelectItem key={ch.id} value={ch.id}>
                        {ch.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>

            <button
              type="button"
              onClick={() => setTplOpen(true)}
              disabled={!maySend}
              className="inline-flex items-center gap-1 rounded-full border border-white/[0.08] bg-white/[0.03] px-2.5 py-0.5 text-[11px] font-medium text-foreground/80 transition-colors hover:bg-white/[0.08] disabled:opacity-40"
              title="Selecionar template aprovado para janela >24h (WhatsApp Cloud / Meta)"
            >
              <FileText className="h-3 w-3 text-sky-400" />
              Templates Meta (&gt;24h)
            </button>
          </div>
        )}

        <div className="flex items-center gap-1.5 sm:gap-2">
          <Button
            variant="ghost"
            size="icon"
            title="Respostas rápidas"
            aria-label="Respostas rápidas"
            onClick={onOpenQuickReplies}
            className="rounded-full"
          >
            <Zap className="h-4 w-4 text-amber-400" />
          </Button>
          <Input
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && suggestions.length === 0) {
                e.preventDefault();
                onSend();
              }
            }}
            disabled={!maySend || sending}
            placeholder={
              maySend
                ? "Digite uma mensagem ( / para respostas rápidas)"
                : channelLocked
                  ? "Envio indisponível nesta caixa"
                  : "Selecione um canal conectado para enviar"
            }
            aria-label="Mensagem"
            className="h-10 min-w-0 flex-1 rounded-full border-transparent bg-[#1f2236] px-4 text-[14px]"
          />
          <Button
            onClick={onSend}
            disabled={!maySend || sending || !text.trim()}
            size="icon"
            aria-label="Enviar mensagem"
            className="size-10 rounded-full"
          >
            <Send className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <Dialog open={tplOpen} onOpenChange={setTplOpen}>
        <DialogContent className="gap-0 p-0 sm:max-w-lg">
          <DialogHeader className="border-b border-border px-5 py-4">
            <DialogTitle className="flex items-center gap-2 font-heading">
              <FileText className="h-4 w-4 text-sky-400" />
              Templates Meta (Janela &gt;24h)
            </DialogTitle>
            <DialogDescription>
              Use modelos aprovados para retomar contato quando passar de 24h sem mensagem do paciente.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] space-y-2 overflow-y-auto p-4">
            {META_TEMPLATES.map((tpl) => {
              const preview = applyMetaTemplate(tpl.body, patientName);
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => handleSelectTemplate(tpl.body)}
                  className="flex w-full flex-col gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 text-left transition-colors hover:border-primary/40 hover:bg-primary/5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-foreground">{tpl.name}</span>
                    <Badge variant="secondary" className="text-[10px]">
                      {tpl.category}
                    </Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground">{tpl.description}</p>
                  <p className="rounded-md bg-black/25 px-2.5 py-2 text-xs leading-relaxed text-foreground/90">
                    {preview}
                  </p>
                </button>
              );
            })}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
