# A partir do Antigravity

[English](antigravity.md) · Estado: ✅ verificado ao vivo com a app 2.42.0 no Windows
([harnesses.md](../harnesses.md#antigravity-convert-mode))

O T3 Code usa o Antigravity como fornecedor, mas não consegue importar o seu histórico. Por isso, o t3sm **converte**
cada conversa do Antigravity numa sessão do Claude Code, e o T3 Code importa-a. Uma conversa convertida continua no
Claude (no T3 Code, ou com `claude --resume <id>`), não no Antigravity. O `t3sm` é o comando que instalas uma vez
([install.md](../install.md)); o `t3sm update` mantém-no atualizado.

## O que é importado

- Todas as conversas da app do Antigravity (`~/.gemini/antigravity`), do `agy` (`~/.gemini/antigravity-cli`) e do IDE
  (`~/.gemini/antigravity-ide`) que tenham transcrição e pasta. O `GEMINI_HOME` muda o `~/.gemini`; o
  `ANTIGRAVITY_DATA_DIR` acrescenta pastas (separadas por vírgulas).
- Os teus pedidos e as respostas. O que o agente fez pelo meio fica numa secção fechada, "Worked through 8 steps":
  abre-a para veres a lista de tarefas e cada comando com o seu resultado (cada um cortado aos 500 caracteres).
- Os artifacts e as imagens. Um artifact feito para ti fica ligado, com o seu resumo; as imagens, as gravações e as
  imagens geradas aparecem na thread. Continuam na pasta do Antigravity: se as apagares lá, a ligação deixa de abrir.
- Cada conversa vai para o projeto da sua pasta, na conta desse projeto (as regras de conta por projeto em
  [accounts.md](../accounts.md)), com o título que tinha no Antigravity.

## O que não é

- **As conversas de antes do agy 1.0.4 (junho de 2026).** O Antigravity guardava-as só num ficheiro `.pb` cifrado,
  que ninguém fora da Google consegue ler. O t3sm conta-as (o `t3sm scan` mostra quantas são) e deixa-as de fora.
- O raciocínio do modelo, as linhas de estado e o contexto que o Antigravity junta a cada pedido.
- As conversas de subagentes e as atualizadas nos últimos 10 minutos (ficam para a próxima).
- Uma conversa sem área de trabalho vai para onde vão as sessões da pasta pessoal: a pasta Geral (`~/T3 Geral`), ou
  para lado nenhum, se escolheste deixá-las de fora.
- As threads de Antigravity do próprio T3 Code: já lá estão.
- As pastas do Antigravity nunca são escritas. O índice (`conversation_summaries.db`) é lido de uma cópia privada que
  é apagada logo a seguir.

## Comandos

```bash
t3sm scan          # as conversas do Antigravity e quantas estão cifradas
t3sm plan          # o resumo conta-as em "Converter e importar"
t3sm apply --dry-run   # o que o apply faria; não escreve nada
t3sm apply
```

## Verificar

No T3 Code, as conversas aparecem como threads do Claude nos seus projetos. Num terminal, na pasta do projeto, o
`claude --resume` também as mostra.

## Desfazer

O `t3sm rollback --run <id>` apaga os ficheiros convertidos que não mudaram desde então (um que continuaste fica e
aparece na lista) e lista as threads importadas. Os dados do Antigravity nunca foram tocados.

Mudaste de ideias? Junta `--archive-threads` a esse rollback e depois o `t3sm recover <id da conversa>` converte a
conversa outra vez, como uma nova.
