import { LinkTabs } from "@/components/link-tabs";
import { FollowupClient } from "@/components/followup/followup-client";
import { AutomacoesClient } from "@/components/automacoes/automacoes-client";
import { WaitlistClient } from "@/components/automacoes/waitlist-client";

const TABS = [
  { key: "orcamentos", label: "Orçamentos" },
  { key: "cadencias", label: "Cadências" },
  { key: "regras", label: "Regras Se/Então" },
  { key: "espera", label: "Lista de Espera" },
];

export default async function AutomacoesPage({
  searchParams,
}: {
  searchParams: Promise<{ aba?: string }>;
}) {
  const { aba } = await searchParams;
  const current =
    aba === "cadencias" || aba === "regras" || aba === "espera" ? aba : "orcamentos";

  return (
    <>
      <LinkTabs base="/automacoes" tabs={TABS} current={current} />
      {current === "cadencias" ? (
        <FollowupClient mode="cadencias" />
      ) : current === "regras" ? (
        <AutomacoesClient />
      ) : current === "espera" ? (
        <WaitlistClient />
      ) : (
        <FollowupClient mode="orcamentos" />
      )}
    </>
  );
}
