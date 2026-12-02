Filtros em um site estático com Roaring bitmaps
===============================================

02 Dec 2026

Introdução
----------

Quando pensamos em um catálogo com filtros, como uma loja ou um site de carros usados, a arquitetura que vem à cabeça é quase sempre a mesma: o navegador manda os filtros para uma API, a API consulta um banco de dados ou um Elasticsearch e devolve a página de resultados. Cada clique em um filtro vira uma requisição.

Esta é a primeira parte de uma série de três artigos sobre uma alternativa: um catálogo com 100.000 carros, com filtros, busca por texto e ordenação, funcionando em um site 100% estático. Não existe backend respondendo às buscas. Quem faz o trabalho é o navegador, usando uma estrutura de dados chamada **Roaring bitmap**.

Neste artigo vamos ver o que é um Roaring bitmap e como o usamos para os filtros. Os próximos falam da busca por texto e da ordenação.

O site de demonstração está em https://static-motors.johnowl.com.

O que são facetas
-----------------

Faceta é o nome que se dá a cada característica pela qual dá para filtrar a lista, como marca, combustível ou tipo de carroceria. É aquele bloco de checkboxes na lateral de uma loja online, em que cada opção mostra entre parênteses quantos itens você vai encontrar se marcá-la: "Gasolina (56.109)", "Diesel (24.269)".

O catálogo de demonstração tem 18 facetas, 6 flags (sim ou não, como "sem acidentes") e 5 filtros por faixa (preço, ano, quilometragem, potência e autonomia). A cada clique, a página precisa responder:

1. quais carros passam nos filtros (por exemplo, BMW **ou** Audi, **e** diesel, **e** entre 10 e 30 mil euros);
2. quantos carros cada valor de cada faceta teria se fosse selecionado.

A segunda pergunta é a mais cara, porque as contagens mudam a cada filtro escolhido.

Se fizermos isso no navegador com `Array.filter` sobre 100.000 objetos, cada clique leva de 100 ms a quase 2 segundos. É lento demais. A solução é tratar os filtros como **conjuntos de ids** e fazer operações de conjunto, que é exatamente o que um bitmap faz bem.

O que é um bitmap
-----------------

Um bitmap representa um conjunto de números inteiros usando um bit por número possível. Se os carros têm ids de 0 a 99.999, o conjunto "carros a diesel" é uma sequência de 100.000 bits, em que o bit `n` vale 1 se o carro `n` é a diesel.

A vantagem é que operações de conjunto viram operações de bits:

- **interseção** (diesel **e** BMW) é um `AND` bit a bit;
- **união** (BMW **ou** Audi) é um `OR`;
- **diferença** (todos **menos** os vendidos) é um `AND NOT`;
- **contar** quantos elementos o conjunto tem é contar bits ligados (o famoso `popcount`).

Veja um exemplo com 16 carros. Cada linha é um bitmap: um bit por carro, 1 se o carro está no conjunto e 0 se não está.

![Três linhas de 16 bits, uma coluna por carro, de 0 a 15. A linha diesel tem bits ligados nos carros 0, 2, 3, 6, 8, 11, 12 e 14. A linha BMW tem bits ligados nos carros 2, 4, 6, 9, 11 e 15. A linha diesel AND BMW, resultado do AND bit a bit, tem bits ligados só nos carros 2, 6 e 11.](img/bitmap-and.png)

O resultado de "diesel **e** BMW" são os carros 2, 6 e 11, e contar os bits ligados dá o total: 3. Um processador faz `AND` em 32 ou 64 bits de uma vez, então intersectar dois conjuntos de 100.000 elementos custa algo como 3.000 operações.

O problema é o espaço. Um bitmap simples de 100.000 bits ocupa 12,5 KB, não importa se o conjunto tem 24.269 carros (os carros a diesel) ou só 45 (os Porsche 911 cupê):

![Duas barras do mesmo comprimento, cada uma representando um bitmap de 100.000 bits. A barra diesel, com 24.269 carros, tem muitos traços espalhados. A barra Porsche 911 cupê, com 45 carros, tem só alguns traços. As duas ocupam 12,5 KB.](img/bitmap-tamanho.png)

No bitmap do Porsche, 99,96% dos bits são zero. Com centenas de valores de facetas, a maior parte deles com poucos carros, isso desperdiça muito espaço e muita banda.

O que é um Roaring bitmap
-------------------------

O Roaring bitmap resolve esse problema dividindo o conjunto em pedaços e escolhendo, para cada pedaço, a representação mais barata. Ele foi proposto por Daniel Lemire e colegas em 2014 e hoje é usado por Lucene, Elasticsearch, Apache Druid, Apache Spark, ClickHouse e muitos outros.

A ideia é simples:

- um id de 32 bits é dividido em duas metades;
- os 16 bits de cima identificam o **container**: a faixa de 65.536 ids a que o id pertence;
- os 16 bits de baixo dizem a posição do id dentro da faixa do container, e só eles são guardados.

Veja o carro de id 70.000 escrito em 32 bits:

![O número 70.000 escrito em 32 bits. Os 16 bits da esquerda, destacados em azul, valem 1 e são a chave. Os 16 bits da direita, destacados em laranja, valem 4.464 e são o valor.](img/roaring-id.png)

Os containers dividem os ids em faixas seguidas de 65.536, como páginas de um livro com 65.536 linhas cada:

| Container (chave) | Faixa de ids |
|---|---|
| 0 | 0 a 65.535 |
| 1 | 65.536 a 131.071 |
| 2 | 131.072 a 196.607 |
| … | … |

O 70.000 está entre 65.536 e 131.071, então fica no container 1. Em forma de conta, a chave é a divisão inteira de 70.000 por 65.536, que dá 1 e deixa resto 4.464. É exatamente isso que as duas metades do número representam: os 16 bits de cima valem 1, a chave, e os 16 bits de baixo valem 4.464, o resto.

Então o carro 70.000 fica no container 1, e dentro dele não se guarda o número 70.000, que precisaria de 32 bits, mas só a posição dele dentro da faixa, 4.464, que cabe em 16 bits. É como um endereço: a chave diz o bairro e o container guarda só o número da casa. Para recuperar o id, basta fazer a conta ao contrário:

```
1 × 65.536 + 4.464 = 70.000
```

- **1** é a chave, o número do container;
- **65.536** é quantos ids cabem em cada container (2¹⁶, todos os números possíveis com 16 bits);
- **1 × 65.536 = 65.536** é onde a faixa do container 1 começa, o primeiro id dele;
- **4.464** é o valor guardado: a distância do carro até o começo da faixa;
- **70.000** é o id original: o começo da faixa mais a distância.

O id completo precisaria de 32 bits (4 bytes). Dentro do container fica só o 4.464, que cabe em 16 bits (2 bytes), e a chave é guardada uma vez só por container, não uma vez por id. Com isso, cada id ocupa 2 bytes em vez de 4.

Cada container tem uma de duas formas:

- **ArrayContainer**: uma lista ordenada desses números de 16 bits, 2 bytes por id. Bom para conjuntos esparsos;
- **BitmapContainer**: um bitmap fixo de 65.536 bits, 8 KB, em que o número de 16 bits é a posição do bit: guardar o 4.464 é ligar o bit 4.464. Bom para conjuntos densos.

O ponto de troca é 4.096 elementos, porque 4.096 × 2 bytes = 8 KB, exatamente o tamanho do bitmap. Abaixo disso o array é menor, acima disso o bitmap é menor.

Veja um Roaring bitmap com três containers:

![À esquerda, a lista de chaves 0, 1 e 5, cada uma com uma seta para o seu container. O container 0 é um array com 45 ids, como 12, 845, 3071 e 65501, ocupando 90 bytes. O container 1 é um bitmap de 30.000 ids e 8 KB, desenhado como uma grade de quadrados azuis e cinzas, com o bit 4.464 destacado em laranja. O container 5 é outro array.](img/roaring-containers.png)

O container 0 tem só 45 ids, então guarda um array ordenado: 90 bytes. O container 1 tem 30.000 ids, então guarda um bitmap de 8 KB. Para saber se o carro 70.000 está no conjunto, a chave 1 leva ao container 1, e basta olhar o bit 4.464. As chaves ficam ordenadas, então achar o container é uma busca binária, e as chaves 2, 3 e 4, que não têm nenhum id, simplesmente não existem: não ocupam nada.

A implementação que usamos é uma versão mínima, imutável, em JavaScript puro, com cerca de 700 linhas. O mesmo arquivo roda no Node (na hora de gerar o site) e no navegador (na hora de consultar). Veja o começo do arquivo `src/roaring.js`:

```js
// A 32-bit id is split in two halves:
//   - the high 16 bits select a *container* (keys[] is sorted),
//   - the low 16 bits are stored inside that container.
// A container holding <= 4096 values is an ArrayContainer (sorted Uint16Array,
// 2 bytes per value). Above that it becomes a BitmapContainer (65536 bits =
// 8 KB, fixed). 4096 * 2 bytes = 8 KB is exactly the break-even point.

export const ARRAY_MAX = 4096;

class ArrayContainer {
  constructor(values) {
    this.values = values; // sorted Uint16Array
  }
  has(v) {
    // binary search over the sorted values
    const a = this.values;
    let lo = 0;
    let hi = a.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >>> 1;
      if (a[m] < v) lo = m + 1;
      else if (a[m] > v) hi = m - 1;
      else return true;
    }
    return false;
  }
}
```

### Procurando o carro 70.000

Vamos ver, passo a passo, o que acontece quando perguntamos se o carro 70.000 está em um conjunto, por exemplo o dos carros a diesel, usando o mesmo Roaring bitmap do desenho anterior. Veja o método `has()` do `RoaringBitmap`:

```js
has(x) {
  const key = x >>> 16;
  const keys = this.keys;
  let lo = 0;
  let hi = keys.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >>> 1;
    const k = keys[m];
    if (k < key) lo = m + 1;
    else if (k > key) hi = m - 1;
    else return this.containers[m].has(x & 0xffff);
  }
  return false;
}
```

**1. Separar a chave e o valor.** Não é preciso dividir nada: duas operações de bits resolvem. `x >>> 16` desloca os bits 16 posições para a direita. Os 16 bits de baixo caem fora, os de cima ocupam o lugar deles, e o resultado é a chave: 1. `x & 0xffff` faz um `AND` com uma máscara que tem 16 zeros em cima e 16 uns embaixo. Os bits de cima são zerados, os de baixo continuam iguais, e o resultado é o valor: 4.464.

![Quatro linhas de 32 bits. A primeira é o número 70.000, com a metade de cima em azul e a de baixo em laranja. A segunda é 70.000 deslocado 16 bits para a direita: a metade de cima foi para a direita e o resultado, 1, é a chave. A terceira é a máscara 0xFFFF, com 16 zeros e 16 uns. A quarta é o resultado do AND com a máscara: só a metade de baixo sobra, e ela vale 4.464, o valor.](img/busca-1-chave.png)

**2. Achar a chave.** As chaves dos containers ficam em uma lista ordenada, então achar a chave 1 é uma busca binária: olhamos o meio da lista; se o valor do meio for maior que o procurado, a resposta só pode estar na metade da esquerda; se for menor, na da direita. No nosso catálogo de 100.000 carros só existem as chaves 0 e 1, então essa busca acaba no primeiro passo. Para ver a busca funcionando, imagine um catálogo maior, com as chaves 0, 1, 5, 7, 12, 20 e 31:

![Duas linhas com as chaves 0, 1, 5, 7, 12, 20 e 31, nas posições 0 a 6. No passo 1, lo está na posição 0, hi na 6 e m na 3, que tem a chave 7, destacada em amarelo. No passo 2, as posições de 3 a 6 ficaram cinzas, lo está na 0, hi na 2 e m na 1, que tem a chave 1, destacada em verde.](img/busca-2-chaves.png)

No passo 1, o meio é a posição 3, com a chave 7. Como 7 é maior que 1, a chave procurada só pode estar à esquerda, e `hi` passa a ser 2. No passo 2, o meio é a posição 1, com a chave 1: achou. Com 7 chaves foram 2 passos; com 1.000 chaves seriam no máximo 10.

**3. Olhar dentro do container.** O container da chave 1 tem 30.000 ids, então é um bitmap. Os 65.536 bits ficam guardados em um `Uint32Array` de 2.048 números de 32 bits, que chamamos de palavras. Para achar o bit 4.464, dividimos o número em duas partes de novo: `4.464 >>> 5` (dividir por 32) dá a palavra, 139, e `4.464 & 31` (o resto da divisão por 32) dá a posição do bit dentro dela, 16. Veja o `has()` do `BitmapContainer`:

```js
has(v) {
  return ((this.words[v >>> 5] >>> (v & 31)) & 1) === 1;
}
```

![Uma fileira de palavras numeradas de 132 a 146, com a palavra 139 destacada em azul. Abaixo, a palavra 139 ampliada em seus 32 bits, numerados de 31 a 0 da esquerda para a direita. O bit 16 está destacado em laranja e vale 1.](img/busca-3-bit.png)

O bit 16 da palavra 139 vale 1, então o carro 70.000 está no conjunto. Se o container fosse um array, o passo 3 seria outra busca binária, agora pelo número 4.464 dentro da lista ordenada do container.

Repare que em nenhum momento o conjunto é percorrido: são algumas comparações e operações de bits, não importa se o conjunto tem 45 ou 30.000 carros.

### Combinando conjuntos

A interseção de dois Roaring bitmaps percorre as duas listas de containers como um merge de listas ordenadas. Só os containers com a mesma chave são combinados, e cada par usa o algoritmo mais rápido para as suas formas (array com array, array com bitmap ou bitmap com bitmap):

```js
and(other) {
  const keys = [];
  const containers = [];
  let i = 0;
  let j = 0;
  while (i < this.keys.length && j < other.keys.length) {
    const a = this.keys[i];
    const b = other.keys[j];
    if (a < b) i++;
    else if (a > b) j++;
    else {
      const c = and(this.containers[i], other.containers[j]);
      if (c !== null) {
        keys.push(a);
        containers.push(c);
      }
      i++;
      j++;
    }
  }
  return new RoaringBitmap(keys, containers);
}
```

Uma decisão importante: toda operação devolve um bitmap novo e nunca altera os de entrada. Com isso, os containers podem ser compartilhados entre bitmaps e podem ser views diretas (sem cópia) sobre o `ArrayBuffer` que veio da rede.

O índice: um bitmap por valor de faceta
---------------------------------------

O trabalho é dividido em duas etapas: o **build**, que roda uma vez e gera arquivos estáticos, e a **consulta**, que roda no navegador a cada clique.

No build, cada carro recebe um id de 0 a 99.999 (a posição dele na lista, ordenada por data de anúncio). Depois o indexador (`src/indexer.js`) gera um Roaring bitmap para cada valor de cada faceta: um para "marca = BMW", outro para "combustível = diesel", e assim por diante. É o mesmo princípio de um índice invertido de um motor de busca: para cada termo, a lista dos documentos que o contêm. A diferença é que a lista é um Roaring bitmap.

Todos esses bitmaps vão para um único arquivo binário, o `index/core.bin`, e um `manifest.json` diz onde está cada um. Os containers do tipo array são gravados com codificação delta e varint (a diferença para o valor anterior, em 1 a 3 bytes), o que deixa o arquivo menor que os 2 bytes por id da memória.

Filtros como álgebra de conjuntos
---------------------------------

Ao abrir a home, o navegador baixa o `manifest.json` e o `core.bin`. A partir daí, aplicar um filtro é combinar bitmaps. Dentro de uma faceta os valores são combinados com `OR` (BMW **ou** Audi) e entre facetas com `AND` (marca **e** combustível). Veja a parte do motor de consulta (`src/engine.js`) que monta a cláusula de uma faceta:

```js
facetClause(facet, terms) {
  const selected = terms[facet.field] ?? [];
  const bitmaps = selected.map((k) => facet.byKey.get(k)?.bitmap).filter(Boolean);
  if (bitmaps.length === 0) return null;
  return facet.op === "and" ? RoaringBitmap.andMany(bitmaps) : RoaringBitmap.orMany(bitmaps);
}
```

Algumas facetas, como "itens de série", usam `AND` também dentro da faceta: quem marca GPS e CarPlay quer carros com os dois. O resultado da consulta é a interseção de todas as cláusulas:

```js
const clauses = this.clauses(state); // facet -> bitmap
const result = clauses.size
  ? this.live(RoaringBitmap.andMany([...clauses.values()]))
  : this.all;
```

O `live()` remove do resultado os carros que foram apagados ou alterados depois do build. Vamos falar disso no terceiro artigo.

As contagens das facetas
------------------------

Essa é a parte que mais pesa em uma implementação ingênua, e onde o bitmap mais ajuda. A regra de usabilidade é: a contagem de cada valor de uma faceta é calculada **sem o filtro da própria faceta**. Assim, com "BMW" selecionado, o "Audi" continua mostrando quantos carros você ganharia ao marcá-lo também.

Para cada valor, a conta é a cardinalidade da interseção entre o resultado "sem a própria faceta" e o bitmap daquele valor. O `andCardinality` conta os bits sem criar o bitmap da interseção:

```js
for (const facet of this.facets) {
  const base = facet.op === "and" ? result : baseWithout(facet.parent ?? facet.field);
  const out = new Uint32Array(facet.values.length);
  for (let i = 0; i < out.length; i++) {
    out[i] = base.andCardinality(facet.values[i].bitmap);
  }
  counts[facet.field] = out;
}
```

São centenas de interseções por clique, e mesmo assim tudo leva 1 ou 2 milissegundos.

Faixas de valores
-----------------

Bitmaps são ótimos para valores discretos, mas preço e quilometragem são números contínuos. Para eles o build gera 32 "baldes" com quantidades parecidas de carros, cada um com seu bitmap, mais a coluna com o valor de cada carro.

Na consulta, os baldes inteiramente dentro da faixa entram direto, e só os dois baldes que cruzam as bordas são refinados olhando a coluna:

```js
for (const b of r.buckets) {
  if (b.max < min || b.min > max) continue;           // fora da faixa
  if (b.min >= min && b.max <= max) {                 // inteiro dentro
    parts.push(b.bitmap);
    continue;
  }
  const ids = [];                                     // na borda: olha a coluna
  b.bitmap.forEach((id) => {
    const v = r.column[id];
    if (v >= min && v <= max) ids.push(id);
  });
  if (ids.length) parts.push(RoaringBitmap.fromSorted(ids));
}
return RoaringBitmap.orMany(parts);
```

Cada faixa fica em um arquivo próprio (`index/range-<campo>.bin`), baixado só quando a pessoa usa aquele filtro.

Os números
----------

Medimos o motor de consulta contra duas implementações com `Array.filter`, calculando a mesma coisa: total, contagens de todas as facetas e a primeira página. A **ingênua** filtra a lista de novo para cada faceta. A de **uma passada** percorre os carros uma única vez, testa cada grupo de filtros e já conta as facetas no caminho, que é o que uma pessoa faria com um pouco de cuidado. Os tempos são de um MacBook com Node 20:

| Consulta | Resultados | Roaring p50 / p95 | Ingênua p50 | Uma passada p50 |
|---|---|---|---|---|
| sem filtros | 99.997 | 0,02 ms / 0,05 ms | 1.789 ms | 646 ms |
| BMW, diesel | 2.072 | 1,88 ms / 2,00 ms | 385 ms | 103 ms |
| SUV, €10k–30k, 2018+ | 14.664 | 0,98 ms / 1,09 ms | 1.145 ms | 358 ms |
| VW ou Audi ou Škoda, automático, GPS + CarPlay, sem acidentes | 7.091 | 1,71 ms / 1,84 ms | 808 ms | 345 ms |
| Porsche 911, cupê, < 50 mil km | 45 | 0,61 ms / 0,73 ms | 502 ms | 151 ms |

Um aviso honesto sobre essa tabela: a linha "sem filtros" é quase de graça para o bitmap porque as contagens já vêm prontas do build, então a comparação justa são as outras linhas, em que o Roaring é de 55 a 360 vezes mais rápido que a versão de uma passada. Uma versão em JavaScript muito otimizada, guardando cada campo em um `TypedArray` em vez de objetos, diminuiria essa diferença, mas não medimos isso. O que dá para afirmar é que, com objetos JavaScript comuns, 100.000 itens já ficam lentos demais para responder a cada clique.

Outro aviso: essa tabela mede só o **cálculo** feito no navegador, ou seja, compara jeitos de filtrar dentro do navegador. Ela não diz quanto tempo a pessoa espera entre o clique e a lista nova na tela, porque isso ainda depende da rede. Vamos ver esse tempo mais adiante.

E o que trafega pela rede para os filtros, medido no site publicado:

| Arquivo | Quando é baixado | Tamanho na rede |
|---|---|---|
| `manifest.json` | sempre | 12 KB |
| `core.bin` (todas as facetas e flags) | ao abrir a home | 1,19 MB |
| JavaScript da aplicação | ao abrir a home | 28 KB |
| uma faixa (ex.: preço) | ao usar o filtro | 270 a 500 KB |

Os desafios
-----------

### O download inicial

Esse é o preço principal. Antes do primeiro filtro, o navegador precisa de 1,2 MB de índice. Em uma conexão 4G isso leva de 1 a 2 segundos. Para diminuir o impacto, a página inicial é HTML pronto, com os primeiros resultados já renderizados, e o índice é baixado em paralelo.

### O que ainda vai pela rede a cada clique

Depois do índice baixado, descobrir **quais** carros entram no resultado e calcular as contagens das facetas leva 1 a 2 ms, sem nenhuma requisição. Mas para **mostrar** os carros a página ainda precisa dos dados de cada card (título, preço, foto), e esses dados não estão no índice.

Os cards ficam em arquivos com 16 carros cada, de cerca de 1 KB comprimido. Uma página com 24 carros espalhados pelo catálogo baixa uns 30 KB desses arquivos, em pedidos pequenos e paralelos, mais as fotos. Na primeira vez que a pessoa usa uma faixa de valores, a ordenação ou a busca, o arquivo daquele índice também é baixado.

Para esconder essa espera, o site começa a baixar os cards antes do clique: quando a pessoa aperta o botão do mouse sobre um filtro, coloca o foco nele ou para o mouse em cima dele por 80 ms. E o que já foi baixado fica no cache do navegador.

Medimos o tempo entre o clique em uma marca e os cards novos na tela, com o cache do navegador desligado e sem o download antecipado, a partir da Holanda, com o servidor no Brasil:

| Clique em | Arquivos de cards | HTTP/2 | HTTP/1.1 |
|---|---|---|---|
| BMW | 28 (49 KB) | 574 ms | 712 ms |
| Audi | 6 (11 KB) | 236 ms | 254 ms |
| Toyota | 11 a 20 | 229 ms | 269 ms |
| Kia | 15 a 16 | 242 ms | 264 ms |

Para comparar, uma única requisição que vai até o servidor, o que um backend faria a cada clique, levou de 220 a 270 ms. Ou seja: no site de demonstração, hoje, um clique custa mais ou menos o mesmo que em um site com backend. Os 2 ms do cálculo somem dentro da ida e volta até o Brasil.

Isso acontece porque os arquivos dos cards ainda não estão em cache na CDN, então cada um vai até o servidor. São arquivos estáticos, que uma CDN pode guardar perto do visitante, e aí a ida e volta cairia para a CDN mais próxima. Não medimos esse caso, porque essa configuração de cache ainda não foi feita no site.

### A importância do HTTP/2

Uma página de resultados pede de 6 a 28 arquivos pequenos de uma vez. No HTTP/1.1, o navegador abre no máximo 6 conexões por site, e os outros pedidos esperam na fila. No HTTP/2, todos vão juntos pela mesma conexão. Na tabela acima, com 28 arquivos, isso fez a diferença entre 574 e 712 ms; com poucos arquivos, a diferença quase não aparece. Por isso o tamanho dos arquivos de cards é um equilíbrio: arquivos com 1 carro só gerariam muitos pedidos, e arquivos grandes trariam carros que não estão na página. Com HTTP/2, 16 carros por arquivo funcionou bem.

### Os dados do carro dentro da foto

Uma ideia que consideramos: as fotos dos carros são sempre baixadas, então por que não colocar os dados do card dentro do arquivo da foto, nos metadados da imagem, e economizar os pedidos dos cards? Os problemas são que a foto é bem maior e chega depois, então o título e o preço só apareceriam quando a imagem terminasse de baixar; e uma tag `<img>` não deixa o JavaScript ler os bytes da imagem, então seria preciso baixar cada foto com `fetch` e montar a imagem na mão, perdendo o carregamento preguiçoso e as otimizações do navegador para imagens. Por isso, por enquanto, os dados ficaram em arquivos separados.

### Por que não um backend que devolve os cards em uma requisição?

Seria mais simples: um endpoint como `/cards?ids=…` devolveria os 24 cards da página em uma resposta só. Não fizemos isso por escolha, não por limitação, e são três motivos.

O primeiro é que o objetivo é justamente não ter backend. Um endpoint que monta respostas sob demanda é uma API exposta à internet, com consultas, validação de parâmetros, alguém tentando pedir 10.000 ids de uma vez, deploy, monitoramento e escala.

O segundo é o cache. Cada combinação de filtros gera uma lista de ids diferente, então quase toda chamada a esse endpoint chegaria ao servidor. Já os arquivos de 16 cards são sempre os mesmos: depois que a CDN guarda um, ele serve para qualquer busca que precise daqueles carros.

O terceiro é que o custo dos vários arquivos é menor do que parece. Com HTTP/2, os pedidos vão juntos pela mesma conexão. Na medição, o clique em Audi, com 6 arquivos, levou 236 ms, o mesmo que uma requisição única até o servidor. O clique em BMW, com 28 arquivos, levou 574 ms. O que pesa é que, sem cache na CDN, cada arquivo ainda vai até o Brasil. Com os arquivos guardados perto do visitante, cada ida e volta seria de algumas dezenas de milissegundos em vez de 214, mas esse caso ainda não medimos.

Se mesmo com o cache os vários arquivos continuarem pesando, existem meios-termos sem backend:

- **páginas prontas para os cliques mais comuns**: um arquivo estático com os primeiros 24 cards de cada valor de faceta ("BMW", "diesel"...), na ordem padrão. Um clique simples vira um arquivo só, em cache na CDN, e as combinações de vários filtros continuam usando os arquivos de 16;
- **uma função na borda da CDN**, como um Cloudflare Worker, que junta os arquivos de cards já em cache e devolve um só. É um backend, mas pequeno, sem banco de dados e rodando na própria CDN;
- **mais dados no índice**: levar título e preço junto com os bitmaps evitaria os pedidos de cards, ao custo de um download inicial maior.

### A compressão que não estava acontecendo

Ao medir para este artigo, descobri que os arquivos `.bin` estavam sendo servidos **sem compressão**. O Caddy e o Cloudflare só comprimem por padrão tipos de texto, e os índices saem como `application/octet-stream`. Ligando a compressão para eles, o `core.bin` caiu de 1,66 MB para 1,19 MB. Vale conferir isso no seu servidor: é um ganho de graça.

### Ids densos

Roaring bitmaps funcionam melhor com ids pequenos e próximos (0, 1, 2...). Os ids reais dos carros precisam ser mapeados para posições, e esse mapa precisa ser estável entre o build e as atualizações.

### O tamanho do catálogo

100.000 carros cabem bem. Para catálogos de milhões de itens (o AutoScout24, um site europeu de venda de carros novos e usados disponível em vários países, tem 2,2 milhões de anúncios), o índice passaria de 20 MB e precisaria ser dividido, por exemplo por país ou por marca, baixando só o pedaço necessário.

Conclusão
---------

Como vimos, Roaring bitmaps transformam filtros e contagens de facetas em operações de conjunto baratas o bastante para rodar no navegador, em 1 ou 2 milissegundos por clique. A vantagem é não precisar de um servidor respondendo às buscas: não existe backend exposto à internet, e o site pode ser servido inteiro por uma CDN.

Isso reduz muito a superfície de ataque. Sem API, não há endpoint para receber uma injeção de SQL, uma autenticação mal feita ou uma requisição pesada repetida milhares de vezes para derrubar o servidor. O que fica exposto são arquivos de leitura, entregues pela CDN, que já é feita para aguentar picos de acesso e ataques de negação de serviço. O servidor de origem só precisa receber as atualizações e pode ficar escondido atrás dela.

A desvantagem é o download inicial do índice, que cresce com o catálogo, e o fato de que a lista de carros ainda depende da rede: sem os arquivos dos cards em cache perto do visitante, um clique custa o mesmo que em um site com backend.

No próximo artigo vamos ver como a busca por texto usa os mesmos bitmaps, inclusive com correção de erros de digitação.

Caso tenha dúvidas ou sugestões, utilize a caixa de comentários abaixo ou entre em contato pelo twitter em @john_owl
