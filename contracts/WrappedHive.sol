// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.30;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

/// @title WrappedHive - HIVE or HBD of the Hive blockchain on Base
/// @notice One contract for each of the two tokens. The operators of the bridge govern it
/// with signatures, which anyone can send
/// @dev The operators sign EIP-712 typed data with the domain of ERC20Permit: the name of the
/// token, version 1, the chain and this contract. The type of each message is in its function
contract WrappedHive is ERC20, ERC20Permit, Pausable {
    using EnumerableSet for EnumerableSet.AddressSet;

    /// @notice The minted deposits, by the transaction on Hive and the operation in it
    mapping(string trxId => mapping(uint32 opInTrx => bool)) public hasMinted;

    /// @notice The least that can be unwrapped (3 decimals), because every payout costs
    /// the treasury a transaction on Hive
    uint256 public constant MIN_UNWRAP = 1000;

    /// @dev Everyone reads them with getAllSigners()
    EnumerableSet.AddressSet private signers;
    mapping(address signer => string hiveUsername) private usernames;
    mapping(string hiveUsername => address signer) private addresses;

    /// @notice An operator of the bridge
    struct Signer {
        string username;
        address addr;
    }

    /// @notice How many signers must sign, except for a pause (one) and a higher threshold
    /// (as many as it asks for)
    uint8 public multisigThreshold;

    /// @notice Start time of the last executed proposal about each subject: the keccak256
    /// hash of the username of an operator, "threshold" or "pause". It makes itself and the
    /// older ones about the same subject useless. Not the others, or a thief could send a
    /// finished one to stop the removal of his key
    mapping(bytes32 subject => uint256 startedAt) public lastProposal;

    /// @notice A burn, which the nodes pay out on Hive. If the username doesn't exist there, the
    /// operators ask the messenger, who burned
    struct Burn {
        address messenger;
        uint64 time;
        uint256 amount;
        string username;
    }

    /// @dev Everyone reads them with getBurns(). Base has five blocks per second, so the nodes
    /// would need too many requests to find the events
    Burn[] private burns;

    /// @param id The index in the list of the burns
    event Unwrap(
        uint256 indexed id,
        address indexed messenger,
        uint256 amount,
        string username
    );

    /// @notice A deposit was minted
    event Wrap(
        address indexed recipient,
        uint256 amount,
        string trxId,
        uint32 opInTrx
    );
    event SignerAdded(address indexed signer, string username);
    event SignerRemoved(address indexed signer, string username);
    event MultisigThresholdUpdated(uint8 oldThreshold, uint8 newThreshold);

    /// @notice Only good signatures from different signers count
    error NotEnoughSignatures();
    /// @notice The proposal is older than a day, not newer than the last one about the same
    /// subject, or from the future
    error InvalidProposalTime();
    /// @notice The address is already a signer, or a username is twice in the constructor
    error SignerAlreadyExists();
    error SignerDoesNotExist();
    /// @notice The threshold must be from 1 to the number of signers
    error InvalidThreshold();
    error InvalidUsername();
    /// @notice The time for the mint of this deposit is over
    error DepositExpired();
    error AlreadyMinted();
    error MustBeNonZero();
    error AmountTooLow();

    /// @param name The name of the token (e.g., "Wrapped HIVE")
    /// @param symbol The symbol of the token (e.g., "wHIVE")
    /// @param initialSigners All the operators, so nobody has to vote right after this
    /// @param threshold How many of them must sign
    constructor(
        string memory name,
        string memory symbol,
        Signer[] memory initialSigners,
        uint8 threshold
    ) ERC20(name, symbol) ERC20Permit(name) {
        for (uint256 i = 0; i < initialSigners.length; i++) {
            _addSigner(initialSigners[i].addr, initialSigners[i].username);
        }
        _setThreshold(threshold);
    }

    // A proposal of the operators is one of the next five functions. They all take the time
    // when it started (of the Hive block with the first vote, in seconds) and the signatures.
    // All of them also work during a pause, so that stolen keys can be removed before its end

    /// @notice Changes how many signatures are needed
    function updateMultisigThreshold(
        uint8 newThreshold,
        uint256 startedAt,
        bytes[] calldata signatures
    ) external {
        _checkProposal(
            "threshold",
            // A higher one needs as many as it asks for, so it can be reached after this
            newThreshold > multisigThreshold ? newThreshold : multisigThreshold,
            abi.encode(
                keccak256(
                    "UpdateMultisigThreshold(uint8 newThreshold,uint256 startedAt)"
                ),
                newThreshold
            ),
            startedAt,
            signatures
        );
        _setThreshold(newThreshold);
    }

    /// @notice Adds an operator, or replaces the key of one in the same step. If it had to be
    /// removed first, the others could be too few to add the new one
    /// @param addr The new key, which can't be the one of any present signer
    /// @param username Hive username of the operator (3-16 characters)
    function addSigner(
        address addr,
        string calldata username,
        uint256 startedAt,
        bytes[] calldata signatures
    ) external {
        _checkProposal(
            keccak256(bytes(username)),
            multisigThreshold,
            abi.encode(
                keccak256(
                    "AddSigner(address addr,string username,uint256 startedAt)"
                ),
                addr,
                keccak256(bytes(username))
            ),
            startedAt,
            signatures
        );
        address old = addresses[username];
        if (old != address(0) && old != addr) {
            _removeSigner(username);
        }
        _addSigner(addr, username);
    }

    /// @notice Removes an operator. The others must be enough for the threshold
    function removeSigner(
        string calldata username,
        uint256 startedAt,
        bytes[] calldata signatures
    ) external {
        // First, so only the others count and they are enough for the threshold after it
        _removeSigner(username);
        _checkProposal(
            keccak256(bytes(username)),
            multisigThreshold,
            abi.encode(
                keccak256("RemoveSigner(string username,uint256 startedAt)"),
                keccak256(bytes(username))
            ),
            startedAt,
            signatures
        );
    }

    /// @notice Stops every wrap, unwrap and transfer. One signer is enough, because it is
    /// urgent. The others can still remove a bad one during the pause, and only then end it
    function pause(uint256 startedAt, bytes[] calldata signatures) external {
        _checkProposal(
            "pause",
            1,
            abi.encode(keccak256("Pause(uint256 startedAt)")),
            startedAt,
            signatures
        );
        // Another one during a pause only stops the votes for the end which started before it
        if (!paused()) {
            _pause();
        }
    }

    /// @notice Ends the pause
    function unpause(uint256 startedAt, bytes[] calldata signatures) external {
        _checkProposal(
            "pause",
            multisigThreshold,
            abi.encode(keccak256("Unpause(uint256 startedAt)")),
            startedAt,
            signatures
        );
        _unpause();
    }

    /// @notice Mints a deposit on Hive. Anyone can send the signatures, and the tokens always
    /// go to the recipient which the operators signed
    /// @param recipient The address in the memo of the deposit
    /// @param amount Token amount (3 decimals, e.g., 1.000 HIVE = 1000)
    /// @param trxId Transaction ID of the deposit on Hive
    /// @param opInTrx Position of the transfer in the transaction
    /// @param deadline Last second for the mint. A pause doesn't extend it. The clock
    /// of Base can be behind after an outage. So the operators can safely pay the deposit back
    /// on Hive once a finalized block is from after it and hasMinted is still false there
    function wrap(
        address recipient,
        uint256 amount,
        string calldata trxId,
        uint32 opInTrx,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        require(block.timestamp <= deadline, DepositExpired());
        // Before the signatures, so if two nodes send the same mint the second fails cheaply
        require(!hasMinted[trxId][opInTrx], AlreadyMinted());
        _checkSignatures(
            multisigThreshold,
            abi.encode(
                keccak256(
                    "Wrap(address recipient,uint256 amount,string trxId,uint32 opInTrx,uint256 deadline)"
                ),
                recipient,
                amount,
                keccak256(bytes(trxId)),
                opInTrx,
                deadline
            ),
            signatures
        );
        hasMinted[trxId][opInTrx] = true;
        _mint(recipient, amount);
        emit Wrap(recipient, amount, trxId, opInTrx);
    }

    /// @notice Burns tokens, and the operators pay the same amount on Hive
    /// @param amount Token amount to burn (3 decimals), at least MIN_UNWRAP
    /// @param username Hive account which gets the payout. Nobody checks here if it exists
    function unwrap(uint256 amount, string calldata username) external {
        // Not the limits of today, because Hive can allow longer usernames later
        uint256 len = bytes(username).length;
        require(len >= 1 && len <= 512, InvalidUsername());
        require(amount >= MIN_UNWRAP, AmountTooLow());
        _burn(msg.sender, amount);
        emit Unwrap(burns.length, msg.sender, amount, username);
        burns.push(
            Burn({
                messenger: msg.sender,
                time: uint64(block.timestamp),
                amount: amount,
                username: username
            })
        );
    }

    function burnCount() external view returns (uint256) {
        return burns.length;
    }

    /// @notice The burns from the index `from` on, the oldest first. Fewer than `limit` or none
    /// at the end of the list
    function getBurns(
        uint256 from,
        uint256 limit
    ) external view returns (Burn[] memory page) {
        uint256 left = Math.saturatingSub(burns.length, from);
        page = new Burn[](Math.min(limit, left));
        for (uint256 i = 0; i < page.length; i++) {
            page[i] = burns[from + i];
        }
    }

    /// @notice The same as HIVE and HBD
    function decimals() public pure override returns (uint8) {
        return 3;
    }

    function getAllSigners() external view returns (Signer[] memory all) {
        all = new Signer[](signers.length());
        for (uint256 i = 0; i < all.length; i++) {
            address addr = signers.at(i);
            all[i] = Signer({username: usernames[addr], addr: addr});
        }
    }

    function _addSigner(address addr, string memory username) private {
        // Otherwise every malformed signature would be one of this signer
        require(addr != address(0), MustBeNonZero());
        uint256 len = bytes(username).length;
        require(len >= 3 && len <= 16, InvalidUsername());
        // Nobody can sign twice, neither with two names nor with two keys
        require(
            signers.add(addr) && addresses[username] == address(0),
            SignerAlreadyExists()
        );
        usernames[addr] = username;
        addresses[username] = addr;
        emit SignerAdded(addr, username);
    }

    function _removeSigner(string memory username) private {
        // Address 0 for an unknown name, and that is never a signer
        address addr = addresses[username];
        require(signers.remove(addr), SignerDoesNotExist());
        delete usernames[addr];
        delete addresses[username];
        emit SignerRemoved(addr, username);
    }

    function _setThreshold(uint8 threshold) private {
        require(
            threshold > 0 && threshold <= signers.length(),
            InvalidThreshold()
        );
        emit MultisigThresholdUpdated(multisigThreshold, threshold);
        multisigThreshold = threshold;
    }

    /// @dev Every proposal works once and for one day, the same as in the nodes. After that
    /// its signatures are useless, also when it never had enough of them. One from the future
    /// would block its subject until then
    /// @param action The type and the values, without startedAt which is the last of each type
    function _checkProposal(
        bytes32 subject,
        uint256 needed,
        bytes memory action,
        uint256 startedAt,
        bytes[] calldata signatures
    ) private {
        require(
            startedAt > lastProposal[subject] &&
                startedAt <= block.timestamp &&
                block.timestamp <= startedAt + 1 days,
            InvalidProposalTime()
        );
        _checkSignatures(
            needed,
            abi.encodePacked(action, startedAt),
            signatures
        );
        lastProposal[subject] = startedAt;
    }

    /// @dev Skips the signatures which don't count, because one of a removed signer must not
    /// stop a mint or a pause. Stops as soon as there are enough
    /// @param message The hash of the type and the values, a string as its hash
    function _checkSignatures(
        uint256 needed,
        bytes memory message,
        bytes[] calldata signatures
    ) private view {
        bytes32 hash = _hashTypedDataV4(keccak256(message));
        address[] memory seen = new address[](needed);
        uint256 count = 0;
        for (uint256 i = 0; i < signatures.length && count < seen.length; i++) {
            // Address 0 for a malformed signature, and that is never a signer
            (address signer, , ) = ECDSA.tryRecover(hash, signatures[i]);
            bool counts = signers.contains(signer);
            for (uint256 j = 0; j < count; j++) {
                counts = counts && seen[j] != signer;
            }
            if (counts) {
                seen[count++] = signer;
            }
        }
        require(count == seen.length, NotEnoughSignatures());
    }

    /// @dev Every mint, burn and transfer comes here, so nothing moves during a pause
    function _update(
        address from,
        address to,
        uint256 value
    ) internal override whenNotPaused {
        super._update(from, to, value);
    }
}
