# Sessões da cloud: o claude.ai/code e a app Claude neste PC

## O que é

As sessões que começas no claude.ai/code ou na app Claude correm na cloud da Anthropic, por isso nem o T3 Code nem
um terminal as veem. O `t3sm cloud` lista-as e o `t3sm cloud pull` traz uma para aqui como uma sessão local normal:

- o código fica no ramo da sessão, numa worktree própria (as tuas árvores de trabalho nunca são alteradas);
- a conversa é escrita na conta Claude certa e pode ser continuada com `claude --resume`;
- é importada para o T3 Code, no projeto do seu repositório.

Só o teu próprio `claude` fala com a cloud, com a tua sessão iniciada. O t3sm nunca vê um token e nenhum modelo é
chamado: listar e trazer não gastam tokens.

## Como usar

- `t3sm cloud` lista as sessões de cada conta e onde cada uma está: só na cloud, neste PC, mais recente na
  cloud, continuada aqui ou continuada nos dois lados.
- O `t3sm start` tem o mesmo no passo da cloud: lista, escolhes, e um sim traz as escolhidas.
- `t3sm cloud pull <id>` mostra o que vai fazer e pergunta uma vez. `--dry-run` só mostra. `--all` leva todas as
  sessões que ainda não estão aqui ou que têm turnos novos na cloud (mais recentes lá, ou continuadas nos dois
  lados).
- A primeira vez pergunta uma pasta base para os repositórios (`<pasta>/<dono>/<repositório>`), só num terminal, e
  guarda-a no config.json como `cloud.baseDir` quando o config.json já existe. Fora de um terminal (um script, um
  agente), passa `--base <pasta>`, também com `--dry-run`. `--base <pasta>` também usa outra pasta só nessa execução.

## Quando algo corre mal

- **O Claude Code não conseguiu listar as sessões:** corre `claude`, depois `/login`, e atualiza o Claude Code. Estes
  pedidos são internos do Claude Code e podem mudar entre versões.
- **O git falhou:** a saída aparece no ecrã. Confirma que consegues clonar o repositório tu mesmo
  (`git clone <url>`) e tenta outra vez. Um ramo que já não existe no remoto usa a cópia principal, com um aviso.
- **Uma sessão fica à espera:** uma sessão ativa na cloud nos últimos 10 minutos vem no próximo pull.
- **Continuada aqui e na cloud:** o pull junta os dois lados numa só conversa, com uma nota para o Claude entre os
  teus turnos e os da cloud. Se juntar pudesse perder um turno (uma ferramenta deixada a meio, um histórico com dois
  ramos, nenhum ponto em comum depois de uma compactação), a cópia da cloud vem como conversa à parte,
  "<título> (cloud)", e a tua fica.
- **O código não avançou:** só avança num checkout que o t3sm criou, no ramo da sessão, sem nada por gravar nem
  ficheiros novos fora do git e sem commits teus que a cloud não tenha. Nos outros casos o ecrã diz quantos commits
  tem cada lado; junta-os tu (`git merge origin/<ramo>`).
- **Uma conversa arquivada:** o `--all` deixa-a de fora. Indica a sessão para a trazer; a conversa nova fica
  arquivada.
- **Neste PC mas não no T3 Code:** o ecrã diz porquê. O `t3sm sync` importa-a quando isso estiver resolvido.
- **Uma sessão compactada:** as mensagens antes da última compactação já não estão disponíveis na cloud.

## Desfazer

`t3sm rollback --run <execução> --archive-threads` remove as sessões trazidas e arquiva as suas threads. Os clones e
as worktrees ficam: apaga-os tu se já não precisares do código. Um ramo que o pull fez avançar fica onde está; o
ecrã do `t3sm rollback` diz isso.
