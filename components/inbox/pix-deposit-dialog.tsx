"use client";

import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { buildPixPayload, formatPixWhatsappMessage } from "../../lib/pix";
import { isMissingDbResourceError } from "../../lib/ui-helpers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Check, Copy, QrCode, Send } from "lucide-react";
import { toast } from "sonner";

function defaultSetting(settings: Record<string, unknown> | null, key: string, fallback = ""): string {
  const val = settings?.[key];
  return typeof val === "string" || typeof val === "number" ? String(val) : fallback;
}

export function PixDepositDialog({
  open,
  onOpenChange,
  patient,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  patient: { id: string; name: string; phone: string | null };
}) {
  const org = useOrg();
  const supabase = useMemo(() => createClient(), []);

  const [pixKey, setPixKey] = useState(() => defaultSetting(org.settings, "pix_key"));
  const [amount, setAmount] = useState(
    () =>
      defaultSetting(org.settings, "pix_default_amount") ||
      defaultSetting(org.settings, "default_deposit_amount", "150")
  );
  const [description, setDescription] = useState("Sinal de consulta");
  const [txid] = useState(() => `CP${Math.random().toString(36).slice(2, 10).toUpperCase()}`);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const numericAmount = Number(String(amount).replace(",", ".")) || 0;
  const effectivePixKey = pixKey.trim() || defaultSetting(org.settings, "pix_key");

  const pixResult = useMemo(() => {
    if (!effectivePixKey) return { payload: "", error: "Informe a chave PIX da clínica" };
    if (numericAmount <= 0) return { payload: "", error: "Informe um valor de sinal maior que zero" };
    try {
      const payload = buildPixPayload({
        pixKey: effectivePixKey,
        merchantName: org.name || "ClinPrime",
        merchantCity: defaultSetting(org.settings, "city", "BRASIL"),
        amount: numericAmount,
        txid,
        description,
      });
      return { payload, error: null as string | null };
    } catch (e) {
      return { payload: "", error: String((e as Error).message) };
    }
  }, [effectivePixKey, numericAmount, org.name, org.settings, txid, description]);

  async function recordCharge(): Promise<"saved" | "fallback"> {
    const { error } = await supabase.from("crm_pix_charges").insert({
      org_id: org.id,
      patient_id: patient.id,
      amount: Number(numericAmount.toFixed(2)),
      description: description.trim() || "Sinal de consulta",
      txid,
      pix_payload: pixResult.payload,
      provider: "manual_pix",
      status: "pending",
      created_by: org.userId,
    });
    if (!error) return "saved";
    if (isMissingDbResourceError(error)) return "fallback";
    throw error;
  }

  async function copyCode() {
    if (!pixResult.payload) {
      toast.error(pixResult.error ?? "Código PIX indisponível");
      return;
    }
    try {
      await navigator.clipboard.writeText(pixResult.payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast.success("Código PIX Copia e Cola copiado");
    } catch {
      toast.error("Não foi possível copiar automaticamente");
    }
  }

  async function sendWhatsapp() {
    if (!pixResult.payload) {
      toast.error(pixResult.error ?? "Preencha chave PIX e valor");
      return;
    }
    if (!patient.phone) {
      toast.error("Paciente sem telefone cadastrado");
      return;
    }
    setBusy(true);
    try {
      const recorded = await recordCharge();
      const text = formatPixWhatsappMessage({
        patientName: patient.name,
        amount: numericAmount,
        description,
        pixPayload: pixResult.payload,
      });
      const { data, error } = await supabase.functions.invoke("whatsapp-send", {
        body: {
          patient_id: patient.id,
          text,
        },
      });
      if (error || data?.error) {
        throw new Error(data?.error ?? error?.message ?? "Falha ao enviar mensagem");
      }
      toast.success(
        recorded === "saved"
          ? "Cobrança PIX registrada e enviada no WhatsApp!"
          : "PIX enviado no WhatsApp! (Histórico local aguardando migração)"
      );
      onOpenChange(false);
    } catch (e) {
      toast.error("Erro ao cobrar sinal PIX", { description: String((e as Error).message) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-md">
        <DialogHeader className="border-b border-border px-5 py-4">
          <DialogTitle className="flex items-center gap-2 font-heading">
            <QrCode className="h-4 w-4 text-emerald-400" />
            Cobrar Sinal PIX
          </DialogTitle>
          <DialogDescription>
            Gere o código EMV PIX Copia e Cola para {patient.name}.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-5 py-4">
          <div className="space-y-1.5">
            <Label htmlFor="pix-key">Chave PIX da clínica</Label>
            <Input
              id="pix-key"
              value={pixKey}
              onChange={(e) => setPixKey(e.target.value)}
              placeholder="CNPJ, telefone, e-mail ou chave aleatória"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="pix-amount">Valor do sinal (R$)</Label>
              <Input
                id="pix-amount"
                type="number"
                min="1"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pix-desc">Descrição</Label>
              <Input
                id="pix-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Sinal de consulta"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>PIX Copia e Cola (EMV)</span>
              <span className="font-mono text-[11px]">TXID: {txid}</span>
            </div>
            {pixResult.payload ? (
              <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-2.5">
                <p className="max-h-24 overflow-y-auto break-all font-mono text-[11px] text-foreground/85 select-all">
                  {pixResult.payload}
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-white/10 p-3 text-xs text-muted-foreground">
                {pixResult.error}
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="border-t border-border px-5 py-3.5">
          <Button type="button" variant="outline" onClick={() => void copyCode()} disabled={!pixResult.payload}>
            {copied ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
            Copiar PIX
          </Button>
          <Button
            type="button"
            variant="success"
            onClick={() => void sendWhatsapp()}
            disabled={busy || !pixResult.payload || !patient.phone}
          >
            <Send className="h-4 w-4" />
            {busy ? "Enviando..." : "Enviar no WhatsApp"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
