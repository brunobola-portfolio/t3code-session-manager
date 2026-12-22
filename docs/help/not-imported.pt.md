# Não importada: o T3 Code não aceitou uma conversa

## O que quer dizer

O t3sm pediu ao T3 Code para importar a conversa, verificou duas vezes e ela não está no T3 Code. Não se perdeu nada:
o ficheiro da sessão está onde estava e o t3sm repôs todas as datas dos ficheiros. A última secção trata de um caso
parecido: uma cópia que o t3sm escreveu e que o T3 Code não aceitou.

## Porque acontece

- A pasta registada na conversa não é a do projeto que o T3 Code abriu (uma pasta que mudou de nome ou de sítio).
- A conversa não tem nenhuma mensagem tua que o T3 Code consiga ler (só resultados de ferramentas ou um resumo).
  Uma sessão só com comandos e sem resposta fica de fora ("nada para mostrar").
- O T3 Code registou um erro para ela (vê os registos em `~/.t3/userdata/logs/`).

## O que fazer

1. Corre `t3sm apply` outra vez: tenta mais uma vez as conversas que falharam.
2. Se voltar a falhar, corre `t3sm plan` e lê o `plan.md`: uma pasta que mudou de sítio pode ser mapeada com `remap`
   no config.json.
3. `t3sm runs` lista cada execução e o que importou; a conversa continua a poder ser tentada outra vez.

## Importada antes e agora deixada de fora

Uma conversa que o t3sm importou, que já não está no T3 Code e que o T3 Code depois recusou importar outra vez,
fica de fora (`removed-in-t3` no `plan.md`). O `t3sm sync` e o `t3sm apply` não voltam a tentá-la. A conversa
continua no seu agente.

## Uma cópia que o t3sm escreveu e que o T3 Code não aceitou

Quando o t3sm converte uma sessão de outro agente, ou copia uma conversa de uma pasta que o T3 Code recusa, escreve
uma transcrição do Claude só sua e pede ao T3 Code para a importar. Se a execução pára a meio, ou o T3 Code salta a
cópia, o ficheiro fica no disco e nenhuma conversa no T3 Code o mostra. A sessão original não é tocada.

O `t3sm doctor` verifica isto (`refused-copies`) e diz, por exemplo:

    O T3 Code não aceitou 4 cópias que o t3sm escreveu: ~/.claude/projects/-code-app/<id>.jsonl (execução 20261201-101500-a1b2, há 2 dias), ~/.claude/projects/-code-app/<id>.jsonl (execução 20261201-101500-a1b2, há 2 dias), ~/.claude/projects/-code-api/<id>.jsonl (execução 20261130-091000-c3d4, há 3 dias), ...

O `t3sm status` indica-o em Bom saber, com cada cópia pela sua pasta e pela sessão de onde foi feita. Lê a lista do
último `t3sm plan` ou ciclo de sincronização, por isso pode estar atrasada até ao próximo; o `status --json` tem-na
em `refusedCopies`.

- **O que conta.** Uma cópia que o t3sm escreveu nos últimos 30 dias e para a qual o T3 Code não tem nenhuma
  conversa: uma sessão de outro agente convertida para o T3 Code (do OpenCode, do Antigravity, ou uma sessão comprimida do Codex),
  uma cópia de uma conversa de uma pasta que o T3 Code recusa, ou uma cópia de uma conversa que começaste no T3 Code
  e lá apagaste, trazida de volta depois do teu sim (`t3sm help orphaned`). Uma cópia que o t3sm escreveu mas que
  nunca pediu ao T3 Code para importar (uma execução que parou a meio) também aparece; o `t3sm apply` volta a
  planeá-la.
- **O que nunca aparece.** Uma cópia com menos de 10 minutos. Uma cópia cuja própria conversa no T3 Code apagaste.
  Uma cuja execução foi desfeita, ou cujo ficheiro já não existe. Uma cópia da cloud, uma junção, uma cópia que segue
  o original e uma cópia do `t3sm recover`.
- **Quão certo está.** O `doctor` avisa quando tem a certeza. Quando há uma cópia por decidir, lê ele próprio as
  conversas do T3 Code que mudaram desde o último ciclo de sincronização (até 40, sem gravar nada). Enquanto alguma
  ficar por ler, ou o T3 Code não der os detalhes dela, não pode ter a certeza, e só dá informação: o próximo ciclo de
  sincronização, ou o `t3sm plan`, lê-as. O `status` mostra uma linha,
  nunca muda o seu nível nem o código de saída, e confere a lista com o diário de cada vez que o corres, por isso uma
  cópia importada ou desfeita entretanto sai da lista. O `doctor` volta a olhar de cada vez.

O que fazer:

1. Corre `t3sm apply`: tenta a cópia outra vez.
2. Se o T3 Code a recusar de novo, `t3sm rollback --run <id> --dry-run` mostra tudo o que essa execução fez e o que
   se remove ao desfazê-la: todas as cópias que escreveu, não só a indicada, e também as outras mudanças dela
   (predefinições de projetos, mudanças do organize, junções). Corre-o sem `--dry-run` só se quiseres desfazer tudo
   isso; os originais ficam nos seus agentes.
3. Ou não faças nada: o t3sm deixa de procurar uma cópia 30 dias depois da execução, e o `doctor` diz quantos dias
   faltam.
