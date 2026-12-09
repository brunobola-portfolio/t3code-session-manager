# Começadas no T3 Code: conversas que o t3sm deixa de fora

## O que quer dizer

Estas conversas foram começadas dentro do T3 Code. O t3sm nunca importa nenhuma tal como está. Esta página trata das
que têm um ficheiro de sessão que não indica a thread do T3 Code; para um ficheiro que indica uma thread que apagaste,
vê `t3sm help orphaned`.

## Como o t3sm as associa

A lista de conversas do T3 Code normalmente não indica a sessão por trás de uma conversa começada lá. Por isso o t3sm
lê os detalhes de cada conversa do Claude no T3 Code que já correu (uma importada só se mudou de agente): uma vez, e
outra vez depois de mudar. Guarda apenas ids e horas, mais marcas para uma leitura falhada e para uma conversa que o
T3 Code deixou de listar (sem títulos, caminhos nem conteúdo), em `t3-sessions.json` na sua pasta de estado. Para
isto basta a permissão `orchestration:read`, que o t3sm já pede.

- O `t3sm plan`, `sync`, `start`, `recover`, `merge` e `cloud pull` guardam o que leem. O `sync --dry-run`, o
  `recover --dry-run`, o `recover --deleted`, o `cloud pull --dry-run`, o `projects` e um `merge` que só lista leem o
  que falta e não guardam nada. O `apply --dry-run` não lê nenhuma: usa o que está guardado. O
  `apply` também, e só volta a ler antes de escrever a cópia de uma conversa cuja thread desapareceu. O `doctor`
  também usa o que está guardado e não guarda nada; só quando uma cópia que o t3sm escreveu ainda não tem par e há
  uma thread por ler é que lê, no máximo, 40 detalhes.
- Na primeira vez pode haver muitas para ler. Um `sync` sem supervisão (o de segundo plano) lê no máximo 100 por
  ciclo, por isso demora vários ciclos. O `t3sm status` diz quantas faltam ler, ou não foi possível ler.
- Uma conversa cujos detalhes o t3sm não consegue interpretar, ou que são grandes demais, não volta a ser pedida até
  mudar ou passar um dia. Até lá conta como uma que não foi possível ler.

## Os três resultados

- **Está no T3 Code.** Uma thread que o T3 Code ainda lista indica-a, agora ou quando o t3sm a leu antes. O `plan.md`
  lista-a como já presente no T3 Code. Não há nada a fazer.
- **Apagada no T3 Code.** O t3sm viu uma thread indicá-la, todas as threads que a indicavam desapareceram, e todas as
  conversas do Claude que o T3 Code lista foram lidas. O `sync` e o `apply` nunca a copiam, e nada te pergunta por
  ela. O `t3sm status` indica-a em Bom saber.
- **Desconhecida.** O t3sm não encontrou nenhuma thread que a indique, por isso deixa-a de fora e nunca a copia por
  iniciativa própria. A conversa continua no Claude Code. O `t3sm status` indica-a em Bom saber.

## Porque é que uma fica desconhecida

- A thread dela foi apagada antes de o t3sm a ler pela primeira vez.
- O T3 Code deu uma sessão nova à thread (`/clear`, ou um recomeço depois de uma retoma falhada) antes de o t3sm a
  ler pela primeira vez, ou entre duas leituras. A sessão anterior não pode ser associada.
- O mesmo aconteceu dentro de uma conversa importada que nunca mudou de agente: o t3sm não lê essas.
- A thread dela ainda não foi lida, ou não foi possível lê-la.
- O T3 Code foi reinstalado e perdeu a lista, ou o ficheiro da sessão foi copiado de outra máquina.

## Quando nada conta como apagado

- Enquanto houver uma só conversa do Claude que o t3sm precise de ler e não esteja lida, nada é dado como apagado.
  Uma que nunca seja possível ler mantém isso assim enquanto o T3 Code a listar.
- Se o T3 Code passar de repente a listar muito menos conversas do que as que o t3sm recorda (desaparecem de uma vez
  mais de 20, e mais de um quarto), o t3sm trata isto como uma reposição e não dá nenhuma dessas como apagada. As que
  desapareceram antes, poucas de cada vez, não entram nessa conta e continuam apagadas. Com outra instalação do
  T3 Code, começa a memória do zero.

## O que fazer

- Está no T3 Code, ou é desconhecida: nada. Podes continuar uma desconhecida num terminal:
  `claude --resume <id da sessão>` (o id é o nome do ficheiro).
- Apagada, e era o que querias: nada.
- Para ver todas as conversas que o t3sm dá como apagadas, com o título, a pasta e o comando que a traz de volta:
  `t3sm recover --deleted`. Só lista: não pergunta nada, não escreve nada e não aceita `--dry-run`. Enquanto houver
  conversas do T3 Code por ler, não consegue dizer quais foram apagadas, e di-lo; o `t3sm status` mostra quantas
  faltam ler.
- Apagada, e queres recuperá-la: `t3sm recover <id da sessão> --dry-run` e depois `t3sm recover <id da sessão>`.
  Volta como cópia fiel com um id novo, importada para o seu projeto. Se uma thread que o t3sm não vê ainda a tiver,
  isto cria um duplicado; enquanto houver conversas por ler, o `recover` avisa que não pode ter a certeza. Desfaz-se
  com `t3sm rollback --run <id> --archive-threads`.
