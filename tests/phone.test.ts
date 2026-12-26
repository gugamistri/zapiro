import { describe, expect, it } from "vitest";
import { composePhone, inferCountryCode, nationalPhonePart } from "../src/phone.js";

describe("composePhone", () => {
  it("monta números nacionais brasileiros com e sem formatação", () => {
    expect(composePhone("55", "11 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "(11) 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "11 8888-8888")).toBe("551188888888");
    expect(composePhone("55", "011 99999-9999")).toBe("5511999999999");
  });

  it("remove o zero de tronco logo após o DDI, com ou sem +/00", () => {
    expect(composePhone("55", "+55 011 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "55 011 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "0055 011 99999-9999")).toBe("5511999999999");
    expect(composePhone("351", "+351 0912 345 678")).toBe("351912345678");
  });

  it("não duplica o DDI quando ele já veio no número", () => {
    expect(composePhone("55", "5511999999999")).toBe("5511999999999");
    expect(composePhone("55", "+55 11 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "0055 11 99999-9999")).toBe("5511999999999");
    expect(composePhone("351", "351912345678")).toBe("351912345678");
    expect(composePhone("351", "+351 912 345 678")).toBe("351912345678");
    expect(composePhone("598", "99 123 456")).toBe("59899123456");
  });

  it("prefere o país selecionado quando o + não trouxe um DDI conhecido", () => {
    expect(composePhone("55", "+11 99999-9999")).toBe("5511999999999");
  });

  it("respeita um DDI conhecido de outro país colado com +", () => {
    expect(composePhone("55", "+351 912 345 678")).toBe("351912345678");
    expect(composePhone("55", "+351 0912 345 678")).toBe("351912345678");
    expect(composePhone("55", "+1 415 555 1234")).toBe("14155551234");
    expect(composePhone("55", "+598 99 123 456")).toBe("59899123456");
  });

  it("mantém como está um + com DDI desconhecido", () => {
    expect(composePhone("55", "+999 011 99999-9999")).toBe("999011999999999");
  });

  it("remove o prefixo de operadora brasileiro (0 + 2 dígitos)", () => {
    expect(composePhone("55", "015 11 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "021 11 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "055 11 99999-9999")).toBe("5511999999999");
  });

  it("não confunde o DDD 55 (Santa Maria) com o DDI", () => {
    expect(composePhone("55", "55 99999-9999")).toBe("5555999999999");
    expect(composePhone("55", "55 9999-9999")).toBe("555599999999");
  });

  it("valida o comprimento nacional típico do país selecionado", () => {
    expect(() => composePhone("55", "123")).toThrow("Confira o número: para +55 informe DDD + número.");
    expect(() => composePhone("55", "119999999999")).toThrow(/Confira o número/);
    expect(() => composePhone("351", "912 345")).toThrow(/Confira o número/);
    expect(() => composePhone("351", "9123456789")).toThrow(/Confira o número/);
    expect(() => composePhone("55", "")).toThrow(/número/);
  });

  it("para internacional de outro DDI valida só 10-15 dígitos", () => {
    expect(() => composePhone("55", "+351 91")).toThrow(/10 a 15/);
  });
});

describe("inferCountryCode", () => {
  it("trata números de 10-11 dígitos como Brasil (formato antigo sem DDI)", () => {
    expect(inferCountryCode("11999999999")).toBe("55");
    expect(inferCountryCode("1133334444")).toBe("55");
    expect(inferCountryCode("14155551234")).toBe("55");
  });

  it("infere outro país só quando o comprimento nacional bate exatamente", () => {
    expect(inferCountryCode("")).toBe("55");
    expect(inferCountryCode("5511999999999")).toBe("55");
    expect(inferCountryCode("5511988880000")).toBe("55");
    expect(inferCountryCode("351912345678")).toBe("351");
    expect(inferCountryCode("595981234567")).toBe("595");
    // 11 dígitos: a regra segura trata como nacional brasileiro, não Uruguai.
    expect(inferCountryCode("59899123456")).toBe("55");
  });
});

describe("nationalPhonePart", () => {
  it("remove o DDI só quando o número restante tem comprimento típico", () => {
    expect(nationalPhonePart("55", "5511988880000")).toBe("11988880000");
    expect(nationalPhonePart("55", "5511999999999")).toBe("11999999999");
    expect(nationalPhonePart("351", "351912345678")).toBe("912345678");
    expect(nationalPhonePart("55", "55119999999")).toBe("55119999999");
  });

  it("devolve como está um número nacional antigo sem DDI", () => {
    expect(nationalPhonePart("55", "11988800000")).toBe("11988800000");
    expect(nationalPhonePart("55", "")).toBe("");
    // "1" é DDI dos EUA/Canadá, mas "11999999999" é um nacional antigo.
    expect(nationalPhonePart("1", "11999999999")).toBe("11999999999");
  });
});
