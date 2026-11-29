import { generateKeyPairSync } from "node:crypto";
import forge from "node-forge";

/**
 * Locally generated certificate chain that STANDS IN for Apple's WWDR + a Pass Type ID certificate,
 * so pass signing and signature verification can be tested without an Apple Developer account.
 * It proves our packaging/signing is structurally correct; it is NOT accepted by real iPhones.
 */
export function makeAppleTestCerts(passTypeId = "pass.test.ocp", teamId = "TEAM123456") {
  const keypair = () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    return {
      priv: forge.pki.privateKeyFromPem(privateKey.export({ type: "pkcs8", format: "pem" }).toString()) as forge.pki.rsa.PrivateKey,
      pub: forge.pki.publicKeyFromPem(publicKey.export({ type: "spki", format: "pem" }).toString()),
      privPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
  };
  const mk = (subject: forge.pki.CertificateField[], issuer: forge.pki.CertificateField[], pub: forge.pki.PublicKey, signWith: forge.pki.rsa.PrivateKey, ca: boolean) => {
    const cert = forge.pki.createCertificate();
    cert.publicKey = pub;
    cert.serialNumber = Math.floor(Math.random() * 1e9).toString(16);
    cert.validity.notBefore = new Date(Date.now() - 86_400_000);
    cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
    cert.setSubject(subject);
    cert.setIssuer(issuer);
    cert.setExtensions([{ name: "basicConstraints", cA: ca }, { name: "keyUsage", digitalSignature: true, keyCertSign: ca }]);
    cert.sign(signWith, forge.md.sha256.create());
    return cert;
  };
  const wwdrSubject = [{ name: "commonName", value: "Test WWDR CA (NOT Apple)" }];
  const ca = keypair();
  const wwdr = mk(wwdrSubject, wwdrSubject, ca.pub, ca.priv, true);
  const signer = keypair();
  const signerCert = mk([{ name: "commonName", value: `Pass Type ID: ${passTypeId}` }, { name: "organizationalUnitName", value: teamId }], wwdrSubject, signer.pub, ca.priv, false);
  return {
    passTypeIdentifier: passTypeId,
    teamIdentifier: teamId,
    wwdrCertificate: forge.pki.certificateToPem(wwdr),
    signerCertificate: forge.pki.certificateToPem(signerCert),
    signerPrivateKey: signer.privPem,
  };
}
