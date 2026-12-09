# Tidy: o que ocupam os ficheiros do t3sm e o que o t3sm tidy remove

## O que quer dizer

O t3sm guarda alguns ficheiros seus na pasta de estado (`~/.t3code-session-manager`): o diário de todas as alterações,
uma pasta por execução de `t3sm plan` e de `t3sm sync`, uma cache de descoberta, os registos e a memória que tem das
threads do T3 Code. A maior parte continua pequena, mas o diário e as pastas de execução só crescem. O `t3sm status` e o
`t3sm doctor` mostram o que estes ficheiros ocupam. Quando arrumar libertaria um espaço que valha a pena, dizem-no, e
nada precisa de ti: é informação, nunca um aviso, e nunca muda um código de saída. Um `t3-sessions.json` acima de 5 MB é
o único aviso, e só no `t3sm doctor`.

## O que faz o t3sm tidy

O `t3sm tidy` mostra o que faria e quanto ocupa agora a pasta de estado, pergunta, e depois faz até dois passos:

- **Pastas de execução.** Remove as pastas de `runs/` com mais de 30 dias, para além das 20 mais recentes. A idade vem
  do nome da pasta (a data da própria execução), nunca da data do ficheiro. Cada pasta é apagada ficheiro a ficheiro,
  nunca de forma recursiva. Uma pasta que mude enquanto o tidy trabalha fica como está ou, se alguns dos seus
  ficheiros já tiverem sido apagados, fica onde o tidy parou.
- **Diário.** Faz o que o `t3sm journal compact` faz com os seus 90 dias por omissão, só quando isso poupa pelo menos
  1 MB. Cada compactação guarda uma cópia completa do diário como estava (`journal.<run>.bak.jsonl`), por isso uma
  compactação pequena deixaria a pasta de estado maior. O t3sm nunca apaga essa cópia; apaga-a quando já não
  precisares dela.

Uma pasta de execução fica, seja qual for a idade, quando:

- um ficheiro dela foi escrito nos últimos 10 minutos (ou tem uma data no futuro): um plano feito com o relógio
  atrasado tem um nome antigo;
- está entre as 20 pastas de execução mais recentes;
- é a pasta do plano mais recente (o que o `t3sm apply` lê), ou a mais recente que tem um plano;
- o diário ainda precisa da execução dela: uma data de ficheiro por repor, ou uma linha danificada que a nomeia;
- tem algo que o t3sm não escreveu, ou não é uma pasta verdadeira (uma ligação).

Um marcador de posição do OneDrive (um ficheiro que ainda não foi descarregado) conta como um ficheiro que o t3sm não
escreveu, ou como uma ligação; de qualquer forma, a pasta dele fica. Isto não foi experimentado com um marcador real.

O `--runs` ou o `--journal` limita o tidy a um passo.

## O que não faz

- **O passo das pastas de execução não se desfaz.** Não é escrito no diário, por isso não aparece no `t3sm runs` e o
  `t3sm rollback` não traz uma pasta de volta. Elas só guardam planos antigos: plan.md, plan.html e plan.json. Corre o
  `t3sm plan` outra vez para ter um novo.
- Nunca corre sozinho. A sincronização em segundo plano não arruma: o `t3sm tidy` só corre quando o corres.
- Não mexe no `t3-sessions.json`, na cache nem nos registos. Os registos rodam por si.

## O que fazer

- O `t3sm tidy --dry-run` mostra a pré-visualização e não escreve nada. O `t3sm tidy` pergunta primeiro; fora de um
  terminal precisa de `--yes` e recusa com o código de saída 2 sem ele. O `--json` escreve o plano e, depois do `--yes`,
  o que foi feito, com chaves em inglês. Todos os objetos têm `size`, o que a pasta de estado ocupa. Quando outra
  execução tem o bloqueio, o objeto tem `locked: true`, os tamanhos (`size` fica null quando não se podem medir) e
  nenhum plano (`runs` e `journal` a null). Quando o estado não se pode ler com o bloqueio (o diário é uma pasta, o
  acesso é recusado), `error` diz a classe do erro e o tidy não remove
  nada. Antes de ler o estado, repõe as horas de ficheiros que uma execução interrompida deixou pendentes, por isso
  esse passo pode já ter corrido.
- Códigos de saída: 0 quando acabou, quando não havia nada a fazer, depois de `--dry-run`, e quando outra execução do
  t3sm tem o bloqueio (diz-o e não muda nada); 1 quando uma pasta não pôde ser removida (fecha o que a possa estar a
  usar e corre outra vez), quando o tidy parou dentro de uma pasta que mudou enquanto corria, ou quando o diário não
  pôde ser lido (o `t3sm doctor` diz porquê); 2 quando precisa de `--yes`.
- A pasta de estado passa dos 100 MB, ou o `journal.jsonl` passa dos 20 MB, e o `t3sm status` diz que vale a pena
  arrumar: corre `t3sm tidy --dry-run` e depois `t3sm tidy`.
- As cópias antigas do diário (`journal.<run>.bak.jsonl`) ficam até as apagares.

## A cache de descoberta tem um teto

As caches de descoberta em `cache/` reconstroem-se, por isso têm um limite: quando passam os 50 MB no conjunto, a
cache que está a ser escrita deixa cair as entradas das conversas escritas há mais tempo, e guarda pelo menos 8 MB
das suas. É a única coisa que o t3sm remove sozinho, e não perde nada: essas conversas são lidas outra vez. Enquanto uma
cache continuar acima do limite, cada ciclo da sincronização lê outra vez as conversas que deixou cair, e os ciclos
ficam mais lentos. O `t3sm status` diz-o durante 24 horas depois de a cache deixar cair entradas ("acima do limite de
50 MB"). Os veredictos de junção, a memória de seguimento e as cópias do OpenCode nunca são deixados cair. Uma cache
normal tem alguns MB, muito abaixo do limite.

## Um t3-sessions.json grande

O `t3-sessions.json` é a memória do t3sm sobre que conversas as threads do T3 Code nomearam: ids e horas, nada mais. É
ele que prova que conversas foram apagadas no T3 Code, por isso o t3sm não o reduz por si (só deixa cair entradas quando
vê o T3 Code recomeçar do zero). Acima de 5 MB, algo cresce de forma inesperada. Não há nada para correr: guarda o
ficheiro e comunica-o.
