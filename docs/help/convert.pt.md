# Conversão: sessões que o t3sm converte antes de importar

## O que quer dizer

O T3 Code não consegue ler algumas sessões tal como estão: as do OpenCode, as do Antigravity e as do Codex que o
Codex comprimiu. O t3sm
escreve uma cópia de cada uma como conversa do Claude, ao lado das outras da conta, e o T3 Code importa essa cópia.
Os teus ficheiros originais nunca mudam.

## Porque falha uma conversão

- O formato do agente mudou e este t3sm não o consegue ler: atualiza o t3sm (`t3sm update`).
- A sessão não pôde ser lida (um ficheiro bloqueado ou danificado): tenta mais tarde; o `t3sm scan` conta os erros
  de leitura.
- A cópia não pôde ser escrita (disco cheio, sem permissão), ou já lá está um ficheiro com o mesmo nome: liberta
  espaço, ou tira esse ficheiro de lá.
- A pasta de destino não pode ser usada (uma pasta temporária ou do sistema): escolhe uma no `t3sm start`.

## Conversas do Antigravity que não aparecem

- As conversas de antes do agy 1.0.4 (junho de 2026) só existem num ficheiro `.pb` cifrado. Ninguém fora da Google as
  consegue ler, por isso o t3sm conta-as e deixa-as de fora (o `t3sm scan` mostra quantas são).
- Uma conversa sem pasta (sem área de trabalho no Antigravity, ou sem o índice) vai para onde vão as sessões da pasta
  pessoal: a pasta Geral, ou para lado nenhum, se escolheste deixá-las de fora.

## O que fazer

Corre `t3sm apply` outra vez depois de resolver a causa. O `t3sm rollback --run <id> --dry-run` mostra as cópias que
uma execução escreveu; um rollback apaga-as, a menos que as tenhas editado.

Para converter outra vez uma conversa depois de um rollback, arquiva também a thread antiga (`t3sm rollback --run <id>
--archive-threads`) e corre `t3sm recover <id da conversa>`. Volta como uma conversa nova. O T3 Code guarda a thread
antiga e nunca volta a importar para ela, por isso o `plan` e o `sync` deixam a conversa de fora até a pedires.
