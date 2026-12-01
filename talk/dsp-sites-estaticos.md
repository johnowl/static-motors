---
marp: true
lang: pt-BR
title: Seu site estático é um sinal
description: O que processamento de sinais de áudio ensina sobre manter um site estático atualizado
paginate: true
size: 16:9
style: |
  section {
    font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
    font-size: 28px;
    color: #1b1b1a;
    background: #ffffff;
    padding: 56px 72px;
    justify-content: flex-start;
  }
  h1 { font-size: 46px; color: #0b0b0b; margin-bottom: 0.4em; }
  h2 { font-size: 30px; color: #52514e; font-weight: 500; margin-top: 0; }
  strong { color: #0b0b0b; }
  em { color: #2a78d6; font-style: normal; font-weight: 600; }
  code { background: #f3f2ee; color: #1b1b1a; border-radius: 4px; padding: 0 6px; }
  pre { background: #f6f5f1; border-radius: 8px; font-size: 22px; line-height: 1.4; }
  pre code { background: none; padding: 0; }
  table { font-size: 24px; border-collapse: collapse; }
  th { background: #f3f2ee; color: #0b0b0b; }
  th, td { border: none; border-bottom: 1px solid #e6e5e0; padding: 8px 16px; }
  blockquote { border-left: 4px solid #eb6834; color: #52514e; padding-left: 20px; margin-left: 0; }
  section::after { color: #8a8983; font-size: 18px; }
  section.lead { justify-content: center; }
  section.lead h1 { font-size: 64px; }
  section.chart { padding-top: 40px; }
  section.chart h1 { font-size: 38px; margin-bottom: 0.2em; }
  section.chart p { margin: 0.3em 0; }
  .muted { color: #8a8983; font-size: 22px; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; }
  .big { font-size: 40px; font-weight: 700; color: #0b0b0b; }
---

<!-- _class: lead -->
<!-- _paginate: false -->

# Seu site estático é um sinal

## O que processamento de áudio ensina sobre manter 100 mil páginas atualizadas

<span class="muted">Static Motors: uma prova de conceito · github.com/johnowl/static-motors</span>

<!--
Abertura: ninguém aqui precisa saber nada de áudio. Vamos usar só cinco ou seis ideias, e cada uma vai virar código que roda.
-->

---

# O cenário

- Um catálogo com **100 mil carros**: filtros, contagens, ordenação e busca
- Tudo **estático**: HTML, JSON e bitmaps comprimidos num CDN; os filtros rodam no navegador
- Nenhum servidor responde às consultas dos visitantes

> Um site estático não é um site sem banco de dados.
> É uma **view** do banco, compilada em arquivos.

E o banco muda o tempo todo: preço caiu, carro vendido, anúncio novo.

<!--
O site no ar: static-motors.johnowl.com. Filtros e busca usam Roaring bitmaps no browser. Hoje o assunto não é a busca, e sim o que acontece quando o dado muda.
-->

---

# A pergunta deste talk

## Quando e quanto republicar?

<div class="cols">
<div>

**A cada evento**
1 mudança = 1 publicação
~200 ms de custo fixo por job
uma rajada de 50 mil eventos vira 50 mil jobs

</div>
<div>

**Rebuild periódico**
tudo de novo a cada hora
~90 s de build
até 1 hora de atraso

</div>
</div>

Entre os dois extremos há uma área inteira da engenharia que resolve esse problema há décadas: **processamento de sinais**.

---

# DSP em um slide

| Termo | No áudio | No nosso site |
|---|---|---|
| **Sinal** | a pressão do ar mudando no tempo | o fluxo de mudanças no banco |
| **Amostra** | uma medição num instante | uma publicação do site |
| **Taxa** | amostras por segundo | publicações por minuto |
| **Filtro** | remove frequências que não interessam | remove mudanças que não interessam |
| **Envelope** | o "volume" de um som ao longo do tempo | a intensidade do tráfego de eventos |
| **Limiar** | a partir de onde um efeito age | a partir de onde mudamos de comportamento |

<!--
DSP = Digital Signal Processing. É o que roda dentro de um plugin de áudio, de um modem, de um celular.
-->

---

# O site é um *sample-and-hold*

```
banco   10 ── 20 ── 30 ─────────────── 25 ── 26 ── 25 ──────
site    10 ━━━━━━━━━━━━━━━━ 30 ━━━━━━━━━━━━━━━━━━━━━━━ 25 ━━━
                            ↑ publica                   ↑ publica
```

- Entre duas publicações, o site **segura o último valor** publicado
- Um conversor digital-analógico faz exatamente isso com o áudio
- A pergunta "quando publicar" vira "**com que frequência amostrar**"

---

# A diferença que muda tudo

No áudio, **cada amostra importa**: perder uma vira um estalo.
Aqui, só importa o **estado final**.

```
10 → 20 → 30     publica só 30
10 → 20 → 10     não publica nada  (as mudanças se anulam)
cria → apaga     noop
```

```js
// a fila guarda QUAIS campos mudaram e o valor ANTES da primeira mudança;
// o job lê o valor atual do banco quando roda
recordChange(db, { carId, op: "update", fields: ["price_eur"], before: { price_eur: 10 } });
```

Descartar amostras intermediárias **não perde informação** para quem lê o site.

<!--
Isso é o que permite todo o resto. Se fosse um log de eventos (extrato bancário, por exemplo), nada disto valeria.
-->

---

# Filtro passa-baixa = *debounce*

```
eventos   ▮▮ ▮▮▮▮  ▮ ▮▮      ▮▮▮ ▮                ▮
          └─────── espera 3 s de silêncio ───────┘
                                       publica ↑
```

- Mudanças rápidas (alta frequência) são absorvidas numa única publicação
- **Problema:** sob tráfego contínuo, o silêncio nunca chega
- **Solução:** um teto, o *max wait* de 20 s. Ninguém espera mais que isso

<span class="muted">quiet time = quanto silêncio basta · max wait = latência máxima garantida</span>

---

# O tamanho do buffer

Medido na PoC: um job que republica N carros alterados

| Carros por job | Tempo do job | Custo por carro | Carros/s |
|---:|---:|---:|---:|
| 1 | 0,20 s | 200 ms | 5 |
| 100 | 0,31 s | 3,1 ms | 319 |
| 1.000 | 1,49 s | 1,5 ms | 672 |
| 10.000 | 12,35 s | 1,2 ms | 810 |

É o mesmo trade-off de uma interface de áudio:
buffer de 64 amostras = **pouca latência, muito overhead**; buffer de 1024 = **eficiente, com atraso**.

---

# E se o buffer se ajustasse sozinho?

## Um compressor

No áudio, o compressor **reduz o volume quando o som passa de um limiar**.
Quatro botões: *threshold*, *ratio*, *attack* e *release*.

Aqui, ele **aumenta as janelas de espera quando o tráfego passa de um limiar**:

```js
ganho = (taxaDeEventos / limiar) ** (1 - 1 / ratio)   // limiar 5 ev/s, ratio 4

//   3 ev/s → ×1     janelas normais (3 s / 20 s)
//  80 ev/s → ×8     janelas de até 15 s / 60 s (com limitador)
```

Mais carga → buffers maiores → mais *coalescing* → menos trabalho por evento.

---

# Medindo o "volume": seguidor de envelope

```js
class EnvelopeFollower {
  step(rate, dtMs) {
    const tau = rate > this.value ? this.attackMs : this.releaseMs;
    this.value += (rate - this.value) * (1 - Math.exp(-dtMs / tau));
    return this.value;
  }
}
```

- É uma **média móvel exponencial** com duas constantes de tempo
- **Attack** curto: percebe rápido que uma rajada começou
- **Release** longo: não esquece a rajada no primeiro segundo de silêncio

<!--
Todo dev já escreveu uma média móvel. A única novidade são as duas velocidades: subir rápido e descer devagar.
-->

---

<!-- _class: chart -->

# Um sinal, dois detectores

![w:1130](img/signal.svg)

<span class="muted">20 minutos simulados: calmo → rajada de 150 ev/s → calmo → tráfego oscilando 50 ↔ 3 ev/s → calmo</span>

---

# Bug nº 1: um detector não serve para tudo

A primeira versão usava um único envelope com release de 20 s.

- Depois da rajada, o compressor **continuava com ganho alto**
- Mudanças feitas na calmaria esperavam até **57 s** (antes eram 20 s)

**Correção:** dois detectores, cada um com seu tempo

| Detector | Release | Pergunta que responde |
|---|---|---|
| Compressor | 5 s | qual janela usar *agora*? |
| Ocupado/calmo | 30 s | o tráfego *realmente* acalmou? |

---

<!-- _class: chart -->

# A janela de espera acompanha o tráfego

![w:1130](img/windows.svg)

Durante a rajada, cada job junta até 60 s de mudanças. Na calmaria, volta aos 20 s.

---

# Bug nº 2: o que já está no buffer não pode esperar mais

Mudanças feitas na calmaria estavam num job aberto **quando a rajada chegou**.
O compressor esticou o prazo daquele job de 20 s para 60 s.

```js
// o prazo é fixado quando o job abre: pode encolher, nunca crescer
const ceiling = job.created_at + Math.min(job.max_wait_ms, this.maxWaitMs) - now;
```

Latência p99 das mudanças feitas na calmaria: **57 s → 20 s**

<!--
No áudio, isso equivale a não mudar o tamanho do buffer que já está sendo tocado.
-->

---

# Agora, os índices

O índice de busca é imutável. As mudanças vão para um segmento separado:

```
  base (imutável)         delta (pequeno)        tombstones
 ┌─────────────────┐   ┌────────────────┐   ┌────────────────┐
 │ 100.000 carros  │ + │ carros novos   │ − │ posições       │
 │ ~1,2 MB (core)  │   │ ou alterados   │   │ removidas      │
 └─────────────────┘   └────────────────┘   └────────────────┘
```

O navegador combina os três a cada consulta (a mesma ideia dos segmentos do Lucene).

De tempos em tempos, um **merge** funde tudo num novo base, como consolidar pistas numa mixagem.

---

# Quando fazer merge?

Medido: um job de 100 carros e o delta que **cada visitante baixa**, conforme o delta cresce

| Carros no delta | Job de 100 carros | Download do delta |
|---:|---:|---:|
| 100 | 0,33 s | 14 KB |
| 2.086 | 0,49 s | 285 KB |
| 5.025 | 0,82 s | 783 KB |
| 9.867 | 1,15 s | 2,1 MB |

O merge leva **3,4 s** e invalida o índice em cache (~3,5 MB) de todos os visitantes.

**Regra:** merge com ≥ 2.000 carros *se o tráfego estiver calmo*, ou já com ≥ 10.000.

---

# "Se o tráfego estiver calmo": o termostato

Um termostato que **liga e desliga em 22 °C** fica ligando e desligando a cada décimo de grau.

Um termostato de verdade **liga em 20 °C e desliga em 23 °C**.

Na eletrônica, isso se chama **Schmitt trigger**: dois limiares, um para subir e outro para descer.

```js
step(x) {
  this.state = this.state ? x > this.off : x >= this.on;  // on = 40, off = 8 eventos/s
  return this.state;
}
```

A faixa entre os dois limiares é a **histerese**: ruído dentro dela não muda a decisão.

---

<!-- _class: chart -->

# Limiar único × Schmitt trigger

![w:1080](img/schmitt.svg)

---

<!-- _class: chart -->

# Quando cada política fez merge

![w:1130](img/merges.svg)

Com o Schmitt trigger, **nenhum merge acontece no meio do tráfego**.

---

# O resultado

Mesmo tráfego (54.740 eventos em 20 min), três políticas:

| | Fixa | Limiar único | Compressor + Schmitt |
|---|---:|---:|---:|
| Jobs | 88 | 72 | 72 |
| Carros republicados | 34.800 | 23.613 | **23.613** (−32%) |
| Latência p99 na calmaria | 20 s | 20 s | **20 s** |
| Latência p99 geral | 20 s | 60 s | 60 s |
| Merges (no meio do tráfego) | 11 (10) | 4 (2) | **2 (0)** |
| Índice republicado | 38 MB | 14 MB | **7 MB** |

O preço: **até 60 s de atraso durante rajadas**. É uma escolha, e fica explícita num parâmetro.

---

# Outras ferramentas do mesmo kit

| Ideia de DSP | Na PoC |
|---|---|
| **Noise gate**: abaixo do limiar, silêncio | re-renderiza a página e compara o hash; se for igual, não grava |
| **Patch bay**: quem está ligado em quem | índice de dependências: campo → páginas que o leram |
| **Delta coding** (ADPCM) | bitmaps guardam diferenças entre ids, em varint |
| **Transformada (DCT)** com perda | ThumbHash: um preview da foto em ~25 bytes |
| **Double buffering** | delta versionado; o anterior fica no ar para quem está no meio de uma leitura |

---

# Onde a analogia quebra

- **Não reconstruímos o sinal.** Nyquist não se aplica; só precisamos do último valor. O problema é *mais fácil* que o de áudio
- **O custo não é uniforme.** Mudar o preço custa ~1 ms por carro; mudar a cor custa ~30 ms (a foto é renderizada de novo). Um compressor de verdade pesaria o tipo de evento
- **O delta é latência acumulada.** Ele não custa nada para o servidor, mas custa download para cada visitante

---

# Para levar

1. Trate mudanças como **sinal** e publicações como **amostras**
2. Guardar **estado** em vez de evento libera o *coalescing*: a capacidade real é *estados distintos por janela*, não eventos por segundo
3. Ajuste o buffer à carga: **compressor** com attack curto e release longo
4. Decisões binárias sobre sinais ruidosos pedem **histerese**
5. **Meça.** Cada limiar destes slides veio de um benchmark

---

<!-- _class: lead -->
<!-- _paginate: false -->

# Obrigado

**Código:** github.com/johnowl/static-motors
**Site:** static-motors.johnowl.com

```sh
npm run bench:control    # as três políticas, 20 min simulados
npm run bench:updates    # custos reais de publicação e merge
```
